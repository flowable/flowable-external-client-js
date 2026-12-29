import {Axios, AxiosBasicCredentials} from "axios";
import {
    AuthBearerTokenCredentials,
    BpmnErrorJobParams,
    CmmnTerminateJobParams,
    CompleteJobParams,
    FailJobParams,
    FlowableExternalWorkerRestClient
} from "./rest-client";
import {ExternalWorkerAcquireJobResponse} from "./external-worker-acquire-job-response";
import { EngineRestVariableType } from "./engine-rest-variable";

/**
 * A short description of a failure, safe to send to the engine.
 *
 * It ends up on the job as its exception message, where anyone who can see the
 * job can read it, so it must not carry the request configuration: an axios
 * error holds the whole config, including basic auth credentials. Serialising
 * the error wholesale put the worker's password on the job.
 */
export function describeError(error: unknown): string {
    if (typeof error === 'string') {
        return error;
    }
    if (!error || typeof error !== 'object') {
        return String(error);
    }
    const candidate = error as { isAxiosError?: boolean, message?: string, response?: { status?: number, data?: unknown } };
    const message = candidate.message ?? String(error);
    if (!candidate.isAxiosError) {
        return message;
    }
    const status = candidate.response?.status;
    const body = candidate.response?.data;
    const detail = body === undefined ? '' : `: ${JSON.stringify(body)}`.slice(0, 512);
    return status === undefined ? message : `${message} (HTTP ${status})${detail}`;
}

export class ExternalWorkerClient {

    private _restClient: FlowableExternalWorkerRestClient;

    constructor(params: ExternalWorkerClientParams) {
        const restClientParams = {
            ...params,
            flowableHost: params.flowableHost || 'https://trial.flowable.com/work',
            workerId: params.workerId || 'js-worker-' + Math.random().toString(26).slice(2)
        }
        this._restClient = new FlowableExternalWorkerRestClient(restClientParams);
    }

    public subscribe(params: ExternalWorkerSubscriptionParams): ExternalWorkerSubscription {
        const concurrency = params.concurrency ?? 1;
        // Infinity would never finish starting consumers, and a fraction would
        // start one more than asked for, so neither is quietly rounded away.
        if (!Number.isInteger(concurrency) || concurrency < 1) {
            throw new Error(`concurrency must be a positive whole number, got ${params.concurrency}`);
        }
        const state = new SubscriptionState((params.waitPeriodSeconds ?? 30) * 1000);

        for (let i = 0; i < concurrency; i++) {
            // Each consumer acquires and locks its own jobs, so the engine's
            // acquire-and-lock is the only coordination needed between them.
            state.consumers.push(this.runConsumer(params, state));
        }
        state.allSettled = Promise.allSettled(state.consumers).then(() => {
            state.settled = true;
        });

        return new ExternalWorkerSubscription(state);
    }

    /** Polls for jobs and hands them to the callback until asked to stop. */
    private async runConsumer(params: ExternalWorkerSubscriptionParams, state: SubscriptionState): Promise<void> {
        while (!state.unsubscribed) {
            try {
                if (await this.pollOnce(params, state)) {
                    return;
                }
            } catch (e) {
                // Last line of defence. A consumer that ends here is gone for
                // good: Promise.allSettled absorbs the rejection, so the
                // subscription would quietly run with one fewer consumer and
                // nothing would say so.
                this.reportError(params, e);
                await state.sleep();
            }
        }
    }

    /** One acquire-and-process cycle. Returns true when the consumer should stop. */
    private async pollOnce(params: ExternalWorkerSubscriptionParams, state: SubscriptionState): Promise<boolean> {
        {
            let jobs: ExternalWorkerAcquireJobResponse[];
            try {
                jobs = await this._restClient.acquireJob({
                    topic: params.topic,
                    numberOfTasks: params.numberOfTasks,
                    numberOfRetries: params.numberOfRetries,
                    lockDuration: params.lockDuration || 'PT1M',
                    scopeType: params.scopeType
                });
                if (!Array.isArray(jobs)) {
                    // A 200 whose body is not a list of jobs. Left alone this
                    // skips the wait below - the length check does not match -
                    // and goes straight back to acquiring, hammering the engine
                    // thousands of times a second rather than failing.
                    throw new Error(`Expected a list of jobs, got ${typeof jobs}`);
                }
            } catch (e) {
                // Nothing may escape this loop. Nobody awaits it while it runs,
                // so an error here becomes an unhandled rejection, which stops
                // the subscription and by default ends the process. Wait and try
                // again, as a worker should when its engine is briefly
                // unreachable or refusing it.
                this.reportError(params, e, undefined);
                jobs = [];
            }

            if (jobs.length === 0) {
                // Only wait when there was nothing to do. While jobs keep coming
                // back, poll again straight away so a backlog is worked through
                // at full speed.
                await state.sleep();
                return false;
            }

            for (const job of jobs) {
                // Stop between jobs rather than mid-job, but keep working
                // through a batch already in hand while unsubscribe is still
                // prepared to wait. Anything not reached stays locked until its
                // lock expires, after which the engine hands it to another
                // worker.
                if (state.unsubscribed && !state.mayKeepDraining()) {
                    return true;
                }
                if (!job || typeof job.id !== 'string') {
                    // There is nothing to complete or fail, and reading an id
                    // off it would end this consumer.
                    this.reportError(params, new Error(`Acquired job has no id: ${JSON.stringify(job)}`));
                    continue;
                }
                await this.invokeJob(params, job);
            }
            return false;
        }
    }

    /** Hands one job to the callback and reports the result to the engine. */
    private async invokeJob(params: ExternalWorkerSubscriptionParams, job: ExternalWorkerAcquireJobResponse): Promise<void> {
        const jobId = job.id;
        try {
            const workResult = await Promise.resolve(params.callbackHandler(job, new WorkerResultBuilder(job)));
            if (!workResult || !workResult.execute) {
                await this._restClient.completeJob({jobId});
            } else {
                await workResult.execute(this._restClient);
            }
        } catch (e) {
            this.reportError(params, e, job);
            try {
                await this._restClient.failJob({jobId, errorMessage: describeError(e)});
            } catch (failure) {
                // The engine would not take the failure either, commonly because
                // it would not take the result for the same reason. Letting this
                // escape would stop the consumer, so report it and move on.
                this.reportError(params, failure, job);
            }
        }
    }

    /** Hands a problem to onError, or logs it when there is no handler. */
    private reportError(params: ExternalWorkerSubscriptionParams, error: unknown, job?: ExternalWorkerAcquireJobResponse): void {
        if (!params.onError) {
            console.error(job ? `Failed to execute job ${job.id}` : 'Failed to acquire jobs', error);
            return;
        }
        try {
            params.onError(error, job);
        } catch (e) {
            // A failing error handler must not take the consumer with it.
            console.error('The onError handler threw', e);
        }
    }

}

/** Shared between a subscription and its consumers. */
class SubscriptionState {
    public unsubscribed: boolean = false;
    /** The consumers' long-lived promises, one per concurrency. */
    public consumers: Promise<void>[] = [];
    /**
     * Whether every consumer has returned. Taken from the promises settling, not
     * from the drain deadline: a consumer that has started a job runs it to the
     * end whatever the deadline says, and with no deadline there is nothing for
     * a clock to compare against.
     */
    public settled: boolean = false;
    /**
     * Until when a stopping consumer may keep working through a batch it already
     * holds. null means stop at the next job.
     */
    public drainUntil: number | null = null;

    /** Resolves once every consumer has returned. */
    public allSettled: Promise<void> = Promise.resolve();

    private sleepers = new Set<() => void>();

    constructor(public waitMs: number) {
    }

    /** Waits for the polling interval, or returns at once once unsubscribed. */
    public sleep(): Promise<void> {
        if (this.unsubscribed) {
            return Promise.resolve();
        }
        return new Promise<void>(resolve => {
            const wake = () => {
                clearTimeout(timer);
                this.sleepers.delete(wake);
                resolve();
            };
            const timer = setTimeout(wake, this.waitMs);
            this.sleepers.add(wake);
        });
    }

    /** Wakes every waiting consumer, so stopping is not held up by the interval. */
    public wakeAll(): void {
        for (const wake of Array.from(this.sleepers)) {
            wake();
        }
    }

    public mayKeepDraining(): boolean {
        return this.drainUntil !== null && Date.now() < this.drainUntil;
    }
}

export class ExternalWorkerSubscription {

    constructor(private state: SubscriptionState) {
    }

    /**
     * Asks the consumers to stop and resolves once they have.
     *
     * Rather than abandoning a batch they already hold, they keep working
     * through it while `timeoutMs` lasts; without one they finish the batch.
     * Whatever is left stays locked until its lock expires, after which the
     * engine hands those jobs to another worker.
     *
     * Resolves to whether every consumer stopped. A `false` means one is still
     * going and may still be posting a result, so shutting down at that point
     * would cut it off. The returned promise can be ignored, in which case this
     * behaves as it always did.
     */
    public unsubscribe(timeoutMs?: number): Promise<boolean> {
        if (!this.state.unsubscribed) {
            this.state.drainUntil = timeoutMs === undefined ? Infinity : Date.now() + timeoutMs;
        }
        this.state.unsubscribed = true;
        this.state.wakeAll();

        const finished = this.state.allSettled.then(() => true);
        if (timeoutMs === undefined) {
            return finished;
        }
        return Promise.race([
            finished,
            // On expiry, report what actually happened rather than what the
            // clock says should have.
            new Promise<boolean>(resolve => {
                const timer = setTimeout(() => resolve(this.state.settled), timeoutMs);
                timer.unref?.();
            }),
        ]);
    }

    /** Whether any consumer is still going. */
    public isRunning(): boolean {
        return !this.state.settled;
    }
}

export class WorkerResultBuilder {

    constructor(private job: ExternalWorkerAcquireJobResponse) {
    }

    success(): WorkerResultSuccess {
        return new WorkerResultSuccess(this.job);
    }

    failure(): WorkerResultFailure {
        return new WorkerResultFailure(this.job);
    }

    bpmnError(): WorkerResultBpmnError {
        return new WorkerResultBpmnError(this.job);
    }

    cmmnTerminate(): WorkerResultCmmnTerminate {
        return new WorkerResultCmmnTerminate(this.job);
    }
}

export class WorkerResultSuccess implements WorkResult {
    private completeJobParams: CompleteJobParams;

    constructor(job: ExternalWorkerAcquireJobResponse) {
        this.completeJobParams = {jobId: job.id, variables: null};
    }

    public variable(name: string, value: any, type: EngineRestVariableType | string): WorkerResultSuccess {
        this.completeJobParams.variables = this.completeJobParams.variables || [];
        this.completeJobParams.variables.push({name, value, type, valueUrl: null});
        return this;
    }

    execute(restClient: FlowableExternalWorkerRestClient): Promise<void> {
        return restClient.completeJob({...this.completeJobParams});
    }

}

export class WorkerResultFailure implements WorkResult {
    private failJobParams: FailJobParams;

    constructor(job: ExternalWorkerAcquireJobResponse) {
        this.failJobParams = {jobId: job.id};
    }

    errorMessage(errorMessage?: string): WorkerResultFailure {
        this.failJobParams.errorMessage = errorMessage;
        return this;
    }

    errorDetails(errorDetails?: string): WorkerResultFailure {
        this.failJobParams.errorDetails = errorDetails;
        return this;
    }

    retries(retries?: number): WorkerResultFailure {
        this.failJobParams.retries = retries;
        return this;
    }

    retryTimeout(retryTimeout?: string): WorkerResultFailure {
        this.failJobParams.retryTimeout = retryTimeout;
        return this;
    }

    execute(restClient: FlowableExternalWorkerRestClient): Promise<void> {
        return restClient.failJob(this.failJobParams);
    }

}

export class WorkerResultBpmnError implements WorkResult {
    private bpmnErrorParams: BpmnErrorJobParams;

    constructor(job: ExternalWorkerAcquireJobResponse) {
        this.bpmnErrorParams = {jobId: job.id};
    }

    public variable(name: string, value: any, type: EngineRestVariableType | string): WorkerResultBpmnError {
        this.bpmnErrorParams.variables = this.bpmnErrorParams.variables || [];
        this.bpmnErrorParams.variables.push({name, value, type, valueUrl: null});
        return this;
    }

    public errorCode(errorCode: string): WorkerResultBpmnError {
        this.bpmnErrorParams.errorCode = errorCode;
        return this;
    }

    execute(restClient: FlowableExternalWorkerRestClient): Promise<void> {
        return restClient.jobWithBpmnError(this.bpmnErrorParams);
    }
}

export class WorkerResultCmmnTerminate implements WorkResult {
    private cmmnTerminateParams: CmmnTerminateJobParams;

    constructor(job: ExternalWorkerAcquireJobResponse) {
        this.cmmnTerminateParams = {jobId: job.id};
    }

    public variable(name: string, value: any, type: EngineRestVariableType | string): WorkerResultCmmnTerminate {
        this.cmmnTerminateParams.variables = this.cmmnTerminateParams.variables || [];
        this.cmmnTerminateParams.variables.push({name, value, type, valueUrl: null});
        return this;
    }

    execute(restClient: FlowableExternalWorkerRestClient): Promise<void> {
        return restClient.jobWithCmmnTerminate(this.cmmnTerminateParams);
    }
}

export interface WorkResult {
    execute(restClient: FlowableExternalWorkerRestClient): Promise<void>;
}

export type ExternalWorkerClientParams = {
    flowableHost?: string;
    workerId?: string;
    auth?: AxiosBasicCredentials | AuthBearerTokenCredentials;
    customizeAxios?: (axios: Axios) => void;
    /**
     * Request timeout in milliseconds, 30 seconds by default. Without one an
     * unresponsive engine holds the subscription for ever.
     */
    timeoutMs?: number;
}

export type ExternalWorkerSubscriptionParams = {
    topic: string;
    /**
     * Called once per acquired job. Return a result to decide the job's fate, or
     * nothing to complete it with no variables - including from an async
     * callback, which is the usual shape when the work waits on something.
     */
    callbackHandler: (acquiredJob: ExternalWorkerAcquireJobResponse, workResultBuilder: WorkerResultBuilder) => WorkResult | void | Promise<WorkResult | void>,
    lockDuration?: string;
    numberOfRetries?: number;
    numberOfTasks?: number;
    scopeType?: string;
    waitPeriodSeconds?: number;
    /**
     * How many consumers to run, one by default. Each polls and locks its own
     * jobs, so no coordination between them is needed. Jobs within one acquired
     * batch are processed one after another by the consumer that acquired them,
     * so raise this rather than `numberOfTasks` to work on more at once.
     *
     * Consumers are interleaved async chains on one event loop, not threads.
     * That gives real overlap for callbacks that wait on something — a REST
     * call, a database — but a callback that computes in JavaScript blocks the
     * loop and will not overlap with anything.
     */
    concurrency?: number;
    /**
     * Called when jobs cannot be acquired, or when the engine will not accept a
     * job's result. `job` is undefined when the failure was not tied to one job.
     * Without a handler these are logged. Either way the subscription carries
     * on: it waits and tries again rather than stopping.
     */
    onError?: (error: unknown, job?: ExternalWorkerAcquireJobResponse) => void;
}
