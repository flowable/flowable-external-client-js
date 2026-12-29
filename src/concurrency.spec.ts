import {afterEach, describe, expect, it} from '@jest/globals';
import nock from "nock";
import {ExternalWorkerClient} from "./external-worker-client";

const flowableHost = 'http://localhost:8090';

function job(id: string) {
    return {id, variables: []};
}

/** Answers one batch of jobs, then nothing. */
function engineServing(jobs: object[], opts: {batches?: number} = {}) {
    const scope = nock(flowableHost);
    scope.post('/external-job-api/acquire/jobs').times(opts.batches ?? 1).reply(200, jobs);
    scope.post('/external-job-api/acquire/jobs').times(200).reply(200, []);
    scope.post(/\/complete$/).times(200).reply(204);
    return scope;
}

describe('concurrency', () => {

    afterEach(() => nock.cleanAll());

    it('works on several jobs at once, and on one by default', async () => {
        for (const [concurrency, expected] of [[1, 1], [4, 4]] as const) {
            nock.cleanAll();
            // One job per acquire, so each consumer picks up its own.
            const scope = nock(flowableHost);
            scope.post('/external-job-api/acquire/jobs').times(8).reply(200, [job('JOB-x')]);
            scope.post('/external-job-api/acquire/jobs').times(200).reply(200, []);
            scope.post(/\/complete$/).times(200).reply(204);

            let inFlight = 0;
            let maxInFlight = 0;
            let done = 0;

            const client = new ExternalWorkerClient({flowableHost, workerId: 'test-worker'});
            const subscription = client.subscribe({
                topic: 'myTopic',
                waitPeriodSeconds: 30,
                concurrency,
                callbackHandler: async () => {
                    inFlight++;
                    maxInFlight = Math.max(maxInFlight, inFlight);
                    await new Promise(resolve => setTimeout(resolve, 60));
                    inFlight--;
                    done++;
                },
            });

            await new Promise(resolve => setTimeout(resolve, 400));
            await subscription.unsubscribe(2000);

            expect(done).toBeGreaterThan(0);
            expect(maxInFlight).toBe(expected);
        }
    });

    it('polls again straight away while jobs remain', async () => {
        // A long wait period: finishing at all proves the interval is only used
        // when an acquire came back empty.
        engineServing([job('JOB-1')], {batches: 5});

        let done = 0;
        const client = new ExternalWorkerClient({flowableHost, workerId: 'test-worker'});
        const subscription = client.subscribe({
            topic: 'myTopic',
            waitPeriodSeconds: 30,
            callbackHandler: () => { done++; },
        });

        await new Promise(resolve => setTimeout(resolve, 300));
        await subscription.unsubscribe(2000);
        expect(done).toBe(5);
    });

    it('unsubscribe resolves once the consumers have stopped', async () => {
        engineServing([job('JOB-1')]);

        let finished = false;
        const client = new ExternalWorkerClient({flowableHost, workerId: 'test-worker'});
        const subscription = client.subscribe({
            topic: 'myTopic',
            waitPeriodSeconds: 30,
            callbackHandler: async () => {
                await new Promise(resolve => setTimeout(resolve, 150));
                finished = true;
            },
        });

        await new Promise(resolve => setTimeout(resolve, 50));
        const stopped = await subscription.unsubscribe(3000);

        expect(stopped).toBe(true);
        expect(finished).toBe(true);   // it waited for the job in hand
    });

    it('finishes the batch it already holds rather than stranding it', async () => {
        // Jobs left in an acquired batch stay locked until their lock expires,
        // so unsubscribe spends its budget working through them.
        engineServing([job('JOB-1'), job('JOB-2'), job('JOB-3'), job('JOB-4')]);

        let done = 0;
        const client = new ExternalWorkerClient({flowableHost, workerId: 'test-worker'});
        const subscription = client.subscribe({
            topic: 'myTopic',
            waitPeriodSeconds: 30,
            numberOfTasks: 4,
            callbackHandler: async () => {
                await new Promise(resolve => setTimeout(resolve, 30));
                done++;
            },
        });

        await new Promise(resolve => setTimeout(resolve, 40));
        await subscription.unsubscribe(3000);
        expect(done).toBe(4);
    });

    it('stops promptly when idle, rather than waiting out the polling interval', async () => {
        nock(flowableHost).post('/external-job-api/acquire/jobs').times(200).reply(200, []);

        const client = new ExternalWorkerClient({flowableHost, workerId: 'test-worker'});
        const subscription = client.subscribe({
            topic: 'myTopic',
            waitPeriodSeconds: 30,   // long: a sleeping consumer must still wake
            concurrency: 3,
            callbackHandler: () => {},
        });

        await new Promise(resolve => setTimeout(resolve, 100));
        const start = Date.now();
        const stopped = await subscription.unsubscribe(5000);
        const took = Date.now() - start;

        expect(stopped).toBe(true);
        expect(took).toBeLessThan(2000);
    });
});

describe('the subscription reports what actually happened', () => {

    afterEach(() => nock.cleanAll());

    it('isRunning follows the consumers, not a deadline', async () => {
        nock(flowableHost).post('/external-job-api/acquire/jobs').times(200).reply(200, []);

        const client = new ExternalWorkerClient({flowableHost, workerId: 'test-worker'});
        const subscription = client.subscribe({
            topic: 'myTopic', waitPeriodSeconds: 0.02, callbackHandler: () => {},
        });

        expect(subscription.isRunning()).toBe(true);
        // No timeout means an endless drain budget; a deadline cannot answer this.
        await subscription.unsubscribe();
        expect(subscription.isRunning()).toBe(false);
    });

    it('reports failure when a callback outlasts the timeout', async () => {
        engineServing([job('JOB-1')]);

        const client = new ExternalWorkerClient({flowableHost, workerId: 'test-worker'});
        const subscription = client.subscribe({
            topic: 'myTopic', waitPeriodSeconds: 30,
            callbackHandler: async () => {
                await new Promise(resolve => setTimeout(resolve, 1500));
            },
        });

        await new Promise(resolve => setTimeout(resolve, 50));
        // The job in hand runs to the end whatever the budget says, so this
        // must report that not everything stopped rather than claiming success.
        const stopped = await subscription.unsubscribe(100);
        expect(stopped).toBe(false);
        expect(subscription.isRunning()).toBe(true);

        await subscription.unsubscribe();
        expect(subscription.isRunning()).toBe(false);
    });

    it('rejects a concurrency that is not a positive whole number', () => {
        const client = new ExternalWorkerClient({flowableHost, workerId: 'test-worker'});
        for (const concurrency of [0, -1, 2.5, Infinity, NaN]) {
            expect(() => client.subscribe({
                topic: 'myTopic', callbackHandler: () => {}, concurrency,
            })).toThrow(/positive whole number/);
        }
    });

    it('treats a response that is not a list of jobs as a failed acquire', async () => {
        // Left alone this skips the wait and goes straight back to acquiring,
        // hammering the engine thousands of times a second.
        nock(flowableHost).post('/external-job-api/acquire/jobs').times(200).reply(200, {message: 'not a list'});

        const errors: unknown[] = [];
        const client = new ExternalWorkerClient({flowableHost, workerId: 'test-worker'});
        const subscription = client.subscribe({
            topic: 'myTopic', waitPeriodSeconds: 0.05, callbackHandler: () => {},
            onError: error => errors.push(error),
        });

        try {
            await new Promise(resolve => setTimeout(resolve, 300));
            expect(errors.length).toBeGreaterThan(0);
            expect((errors[0] as Error).message).toMatch(/Expected a list of jobs/);
            // It waits between attempts rather than spinning.
            expect(errors.length).toBeLessThan(20);
        } finally {
            await subscription.unsubscribe(2000);
        }
    });
});

describe('a consumer cannot be lost', () => {

    afterEach(() => nock.cleanAll());

    it('survives a job entry that is not a job', async () => {
        // Promise.allSettled absorbs a rejected consumer, so without this the
        // subscription would quietly run with one fewer and say nothing.
        nock(flowableHost)
            .post('/external-job-api/acquire/jobs').reply(200, [null])
            .post('/external-job-api/acquire/jobs').times(200).reply(200, []);

        const errors: unknown[] = [];
        const client = new ExternalWorkerClient({flowableHost, workerId: 'test-worker'});
        const subscription = client.subscribe({
            topic: 'myTopic', waitPeriodSeconds: 0.02, callbackHandler: () => {},
            onError: error => errors.push(error),
        });

        try {
            await new Promise(resolve => setTimeout(resolve, 200));
            expect(errors.length).toBeGreaterThan(0);
            expect((errors[0] as Error).message).toMatch(/no id/);
            expect(subscription.isRunning()).toBe(true);
        } finally {
            await subscription.unsubscribe(2000);
        }
    });

    it('keeps every consumer when one meets a bad job', async () => {
        nock(flowableHost)
            .post('/external-job-api/acquire/jobs').reply(200, [null])
            .post('/external-job-api/acquire/jobs').times(200).reply(200, [job('JOB-1')])
            .post(/\/complete$/).times(400).reply(204);

        let inFlight = 0;
        let maxInFlight = 0;
        const client = new ExternalWorkerClient({flowableHost, workerId: 'test-worker'});
        const subscription = client.subscribe({
            topic: 'myTopic', waitPeriodSeconds: 0.02, concurrency: 3,
            callbackHandler: async () => {
                inFlight++;
                maxInFlight = Math.max(maxInFlight, inFlight);
                await new Promise(resolve => setTimeout(resolve, 40));
                inFlight--;
            },
            onError: () => {},
        });

        try {
            await new Promise(resolve => setTimeout(resolve, 400));
            // All three still working: a bad entry cost no consumer.
            expect(maxInFlight).toBe(3);
        } finally {
            await subscription.unsubscribe(2000);
        }
    });
});

describe('what is sent to the engine on failure', () => {

    afterEach(() => nock.cleanAll());

    it('never carries the request configuration, which holds the credentials', async () => {
        let failBody: any;
        nock(flowableHost)
            .post('/external-job-api/acquire/jobs').reply(200, [job('JOB-1')])
            .post('/external-job-api/acquire/jobs/JOB-1/complete').reply(409, {message: 'conflict'})
            .post('/external-job-api/acquire/jobs/JOB-1/fail', body => { failBody = body; return true; }).reply(204)
            .post('/external-job-api/acquire/jobs').times(200).reply(200, []);

        const client = new ExternalWorkerClient({
            flowableHost, workerId: 'test-worker',
            auth: {username: 'admin', password: 'sup3rs3cr3t'},
        });
        const subscription = client.subscribe({
            topic: 'myTopic', waitPeriodSeconds: 0.02, callbackHandler: () => {}, onError: () => {},
        });

        try {
            const deadline = Date.now() + 3000;
            while (failBody === undefined && Date.now() < deadline) {
                await new Promise(resolve => setTimeout(resolve, 10));
            }
            expect(failBody).toBeDefined();
            const sent = JSON.stringify(failBody);
            expect(sent).not.toContain('sup3rs3cr3t');
            expect(sent).not.toContain('password');
            // Still says something useful.
            expect(failBody.errorMessage).toMatch(/409/);
        } finally {
            await subscription.unsubscribe(2000);
        }
    });
});
