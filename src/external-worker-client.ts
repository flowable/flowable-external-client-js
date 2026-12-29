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
        const timeoutInformation = new TimeoutInformation((params.waitPeriodSeconds || 30) * 1000);
        // don't use timeout for immediate consumption of first messages
        timeoutInformation.timeout = setTimeout(() => this.consume(params, timeoutInformation), 0);
        return new ExternalWorkerSubscription(timeoutInformation);
    }

    private async consume(params: ExternalWorkerSubscriptionParams, timeoutInformation: TimeoutInformation): Promise<void> {
        timeoutInformation.timeout = null;
        let jobs: ExternalWorkerAcquireJobResponse[] = [];
        do {
            try {
                jobs = await this._restClient.acquireJob({
                    topic: params.topic,
                    numberOfTasks: params.numberOfTasks,
                    numberOfRetries: params.numberOfRetries,
                    lockDuration: params.lockDuration || 'PT1M',
                    scopeType: params.scopeType
                });
            } catch (e) {
                // Nothing may escape this function. It runs from a timer, so
                // nobody is waiting on the promise it returns: an error here
                // becomes an unhandled rejection, which stops the subscription
                // and by default takes the whole process down with it. Wait and
                // try again instead, as a worker should when its engine is
                // briefly unreachable or refusing it.
                this.reportError(params, e, undefined);
                jobs = [];
            }

            for (const job of jobs) {
                if (timeoutInformation.unsubscribed) {
                    return;
                }
                await this.invokeJob(params, job);
            }

            if (timeoutInformation.unsubscribed) {
                return;
            }
        } while (jobs.length > 0);
        timeoutInformation.timeout = setTimeout(() => this.consume(params, timeoutInformation), timeoutInformation.waitMs);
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
                await this._restClient.failJob({jobId, errorMessage: typeof e === 'string' ? e : this.stringify(e)});
            } catch (failure) {
                // The engine would not take the failure either, commonly because
                // it would not take the result for the same reason. Letting this
                // escape would stop the subscription, so report it and move on.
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
            // A failing error handler must not take the subscription with it.
            console.error('The onError handler threw', e);
        }
    }

    private stringify(obj) {
        let cache = [];
        let str = JSON.stringify(obj, function (key, value) {
            if (typeof value === "object" && value !== null) {
                if (cache.indexOf(value) !== -1) {
                    // Circular reference found, discard key
                    return;
                }
                // Store value in our collection
                cache.push(value);
            }
            return value;
        });
        cache = null; // reset the cache
        return str;
    }
}

class TimeoutInformation {
    public unsubscribed: boolean = false;
    public timeout: NodeJS.Timeout = null;

    constructor(public waitMs: number) {
    }
}

export class ExternalWorkerSubscription {

    constructor(private timeoutInformation: TimeoutInformation) {
    }

    public unsubscribe() {
        this.timeoutInformation.unsubscribed = true;
        if (this.timeoutInformation.timeout) {
            clearTimeout(this.timeoutInformation.timeout);
        }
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
    callbackHandler: (acquiredJob: ExternalWorkerAcquireJobResponse, workResultBuilder: WorkerResultBuilder) => WorkResult | Promise<WorkResult> | void,
    lockDuration?: string;
    numberOfRetries?: number;
    numberOfTasks?: number;
    scopeType?: string;
    waitPeriodSeconds?: number;
    /**
     * Called when jobs cannot be acquired, or when the engine will not accept a
     * job's result. `job` is undefined when the failure was not tied to one job.
     * Without a handler these are logged. Either way the subscription carries
     * on: it waits and tries again rather than stopping.
     */
    onError?: (error: unknown, job?: ExternalWorkerAcquireJobResponse) => void;
}
