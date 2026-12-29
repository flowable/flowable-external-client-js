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
