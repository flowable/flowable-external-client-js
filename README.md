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
