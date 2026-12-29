# Flowable External Worker Library for Javascript

[![Latest Version](https://img.shields.io/npm/v/@flowable-oss/external-worker-client.svg)](https://www.npmjs.com/package/@flowable-oss/external-worker-client)
[![license](https://img.shields.io/hexpm/l/plug.svg)](https://github.com/flowable/flowable-external-client-js/blob/main/LICENSE)

![Flowable Actions CI](https://github.com/flowable/flowable-external-client-js/actions/workflows/main.yml/badge.svg?branch=main)

An _External Worker Task_ in BPMN or CMMN is a task where the custom logic of that task is executed externally to Flowable, i.e. on another server.
When the process or case engine arrives at such a task, it will create an **external job**, which is exposed over the REST API.
Through this REST API, the job can be acquired and locked.
Once locked, the custom logic is responsible for signalling over REST that the work is done and the process or case can continue.

This project makes implementing such custom logic in Javascript or Typescript easy by not having the worry about the low-level details of the REST API and focus on the actual custom business logic.
Integrations for other languages are available, too.

## Authentication

The library allows to either authenticate with basic authentication with the parameter `auth` requiring `username` and `password`.

To use a personal access token you can specify the parameter `auth` and add `token` as a parameter.

Alternatively, `customizeAxios` can be used to directly customize the REST client.

## Installation

To install the external worker library, execute the following command:

```
npm install @flowable-oss/external-worker-client
```

## Sample

### Flowable Trial

The usage with Flowable Trial is simpler, since everything is pre-configured.
However, it's required to either use the user credentials or to pre-configure a personal access token.

```javascript
import {ExternalWorkerAcquireJobResponse, ExternalWorkerClient, WorkerResultBuilder} from "@flowable-oss/external-worker-client";

const externalWorkerClient = new ExternalWorkerClient({
    auth: {
        token: '<personal-access-token>'
    }
});

const subscription = externalWorkerClient.subscribe({
    topic: "myTopic",
    numberOfTasks: 1,
    callbackHandler(job: ExternalWorkerAcquireJobResponse, workResultBuilder: WorkerResultBuilder) {
        console.log(`Execute job: ${job.id}`);
        return workResultBuilder.success();
    }
});
```

### Local

The following is an example how you can connect to a Flowable instance running at `http://host.docker.internal:8090` and process all messages retrieved on the topic `myTopic`:

```typescript
import {ExternalWorkerAcquireJobResponse, ExternalWorkerClient, WorkerResultBuilder} from "@flowable-oss/external-worker-client";

const externalWorkerClient = new ExternalWorkerClient({
    flowableHost: 'http://host.docker.internal:8090',
    auth: {
        username: 'admin',
        password: 'test'
    }
});

const subscription = externalWorkerClient.subscribe({
    topic: "myTopic",
    numberOfTasks: 1,
    callbackHandler(job: ExternalWorkerAcquireJobResponse, workResultBuilder: WorkerResultBuilder) {
        console.log(`Execute job: ${job.id}`);
        return workResultBuilder.success();
    }
});
```

## Concurrency

By default a subscription runs a single consumer, processing one job at a time.
Pass `concurrency` to run more:

```javascript
const subscription = client.subscribe({
    topic: 'myTopic',
    callbackHandler: myCallback,
    concurrency: 4
});
```

Each consumer polls and locks its own jobs, so no coordination between them is
needed: the engine's acquire-and-lock is what keeps two consumers from getting
the same job. That is also how you scale across several worker processes.

Jobs within one acquired batch are processed one after another by the consumer
that acquired them, so raise `concurrency` rather than `numberOfTasks` to work on
more at once.

**Consumers are interleaved async chains on one event loop, not threads.** That
gives real overlap for a callback that waits on something — a REST call, a
database, a child process — but a callback that computes in JavaScript blocks the
loop and will not overlap with anything. Use worker threads or separate
processes for that.

### Polling

`waitPeriodSeconds` applies **only** when an acquire returned no jobs. While jobs
keep coming back, consumers poll again straight away, so a backlog is worked
through at full speed.

A job's lock starts when its batch is acquired, not when the consumer reaches it,
so keep `numberOfTasks` × your slowest callback comfortably below `lockDuration`.

## Stopping

```javascript
await subscription.unsubscribe();        // finish the batch in hand, then stop
await subscription.unsubscribe(30_000);  // ...but no longer than 30 seconds
subscription.isRunning();                // whether any consumer is still going
```

`unsubscribe` resolves to whether every consumer stopped. A `false` means one is
still going and may still be posting a result, so shutting the process down then
would cut it off. The promise can be ignored, in which case this behaves as it
always did.

Rather than abandoning a batch they already hold, consumers keep working through
it while the timeout lasts; without one they finish the batch. Whatever is left
stays locked until `lockDuration` expires, after which the engine hands those
jobs to another worker.

Consumers stop between jobs, never part-way through one, so a result is always
reported for a job that was started.

## Error Reporting

A subscription keeps running when it cannot acquire jobs or when the engine will
not accept a job's result. Pass `onError` to find out when that happens:

```javascript
const subscription = client.subscribe({
    topic: 'myTopic',
    callbackHandler: myCallback,
    onError: (error, job) => {
        console.error(job ? `problem with job ${job.id}` : 'could not acquire jobs', error);
    }
});
```

`job` is undefined when the failure was not tied to one job, such as a failed
acquire. Without a handler these are logged. Either way the subscription waits
and tries again rather than stopping — previously an error from acquiring jobs
escaped as an unhandled rejection, which stopped the subscription and, by
default, ended the Node process.

## Request Timeout

Requests time out after 30 seconds. axios applies no timeout of its own, so
without one an unresponsive engine holds a subscription for ever: the poll never
settles, nothing is retried and nothing is logged.

```javascript
const client = new ExternalWorkerClient({flowableHost, timeoutMs: 60000});
```

`customizeAxios` runs afterwards, so it can still override this.
