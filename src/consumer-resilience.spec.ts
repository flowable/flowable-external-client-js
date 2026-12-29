import {afterEach, describe, expect, it} from '@jest/globals';
import nock from "nock";
import {ExternalWorkerClient} from "./external-worker-client";
import {DEFAULT_TIMEOUT_MS} from "./rest-client";

const flowableHost = 'http://localhost:8090';

/** Waits until a condition holds, or gives up. */
async function waitFor(condition: () => boolean, timeoutMs = 3000): Promise<boolean> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        if (condition()) {
            return true;
        }
        await new Promise(resolve => setTimeout(resolve, 10));
    }
    return condition();
}

describe('a subscription survives what the engine throws at it', () => {

    afterEach(() => nock.cleanAll());

    it('keeps polling when acquiring jobs fails, and reports it', async () => {
        // The acquire runs from a timer, so an error escaping it becomes an
        // unhandled rejection: the subscription stops and Node ends the process.
        nock(flowableHost).post('/external-job-api/acquire/jobs').times(20).reply(401, {message: 'nope'});

        const errors: unknown[] = [];
        const client = new ExternalWorkerClient({flowableHost, workerId: 'test-worker'});
        const subscription = client.subscribe({
            topic: 'myTopic',
            callbackHandler: () => {},
            waitPeriodSeconds: 0.02,
            onError: error => errors.push(error),
        });

        try {
            expect(await waitFor(() => errors.length >= 3)).toBe(true);
        } finally {
            subscription.unsubscribe();
        }
    });

    it('reports a refused result without stopping, even when failing the job is refused too', async () => {
        // A completion refused with a 409 is answered by failing the job, which
        // the engine refuses for the same reason. Neither may escape.
        nock(flowableHost)
            .post('/external-job-api/acquire/jobs')
            .reply(200, [{id: 'JOB-1', variables: []}])
            .post('/external-job-api/acquire/jobs/JOB-1/complete').reply(409, {message: 'locked by another worker'})
            .post('/external-job-api/acquire/jobs/JOB-1/fail').reply(409, {message: 'locked by another worker'})
            .post('/external-job-api/acquire/jobs').times(20).reply(200, []);

        const errors: unknown[] = [];
        const client = new ExternalWorkerClient({flowableHost, workerId: 'test-worker'});
        const subscription = client.subscribe({
            topic: 'myTopic',
            callbackHandler: () => {},
            waitPeriodSeconds: 0.02,
            onError: error => errors.push(error),
        });

        try {
            // Both the refused completion and the refused failure are reported,
            // and the subscription is still going afterwards.
            expect(await waitFor(() => errors.length >= 2)).toBe(true);
        } finally {
            subscription.unsubscribe();
        }
    });

    it('carries on when the callback throws', async () => {
        nock(flowableHost)
            .post('/external-job-api/acquire/jobs')
            .reply(200, [{id: 'JOB-1', variables: []}])
            .post('/external-job-api/acquire/jobs/JOB-1/fail').reply(204)
            .post('/external-job-api/acquire/jobs').times(20).reply(200, []);

        const errors: unknown[] = [];
        const client = new ExternalWorkerClient({flowableHost, workerId: 'test-worker'});
        const subscription = client.subscribe({
            topic: 'myTopic',
            callbackHandler: () => { throw new Error('callback blew up'); },
            waitPeriodSeconds: 0.02,
            onError: error => errors.push(error),
        });

        try {
            expect(await waitFor(() => errors.length >= 1)).toBe(true);
            expect((errors[0] as Error).message).toBe('callback blew up');
        } finally {
            subscription.unsubscribe();
        }
    });

    it('does not let a throwing onError handler stop the subscription', async () => {
        nock(flowableHost).post('/external-job-api/acquire/jobs').times(20).reply(500, {});

        let calls = 0;
        const client = new ExternalWorkerClient({flowableHost, workerId: 'test-worker'});
        const subscription = client.subscribe({
            topic: 'myTopic',
            callbackHandler: () => {},
            waitPeriodSeconds: 0.02,
            onError: () => { calls++; throw new Error('handler blew up'); },
        });

        try {
            expect(await waitFor(() => calls >= 3)).toBe(true);
        } finally {
            subscription.unsubscribe();
        }
    });

    it('applies a request timeout, since axios applies none of its own', () => {
        const client = new ExternalWorkerClient({flowableHost, workerId: 'test-worker'});
        expect((client as any)._restClient.axios.defaults.timeout).toBe(DEFAULT_TIMEOUT_MS);

        const custom = new ExternalWorkerClient({flowableHost, workerId: 'test-worker', timeoutMs: 1234});
        expect((custom as any)._restClient.axios.defaults.timeout).toBe(1234);
    });
});
