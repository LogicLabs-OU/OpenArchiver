import Redis from 'ioredis';
import { connection } from '../config/redis';
import { workerHeartbeatKey } from './supervision';

/**
 * Container health check for a worker: exits 0 when the queue's heartbeat key exists, 1 otherwise.
 *
 * Usage: node dist/workers/healthcheck.js <queue-name>
 *
 * Reads the same key superviseWorker() refreshes every 30 seconds and the API reads before telling a
 * user that queued work will be picked up, so a container reported healthy is one the API also
 * considers alive. The key outlives a stopped worker by up to its TTL; a worker whose run loop stops
 * exits on its own, so this mostly catches a process that is wedged before it could do so.
 *
 * Deliberately loads only the Redis config and the key format, not the database or search clients: a
 * health check that did would fail for reasons unrelated to the worker it is checking.
 *
 * Must always terminate. Docker kills a check that overruns its timeout, but counts that as a
 * failure only after waiting the full timeout, so a hung connection would report late.
 */
const DEADLINE_MS = 5_000;

const queueName = process.argv[2];
if (!queueName) {
	console.error('Usage: healthcheck.js <queue-name>');
	process.exit(2);
}

const deadline = setTimeout(() => {
	console.error(`Health check for "${queueName}" timed out reaching Redis`);
	process.exit(1);
}, DEADLINE_MS);
deadline.unref();

const { host, port, password, username, tls } = connection as {
	host?: string;
	port?: number;
	password?: string;
	username?: string;
	tls?: object;
};

const client = new Redis({
	host,
	port,
	password,
	username,
	tls,
	lazyConnect: true,
	maxRetriesPerRequest: 1,
	retryStrategy: () => null,
	connectTimeout: DEADLINE_MS - 1_000,
});
// Errors surface through the rejected command below; without a listener ioredis also logs them.
client.on('error', () => undefined);

const run = async (): Promise<boolean> => {
	await client.connect();
	const exists = await client.exists(workerHeartbeatKey(queueName));
	return exists === 1;
};

run()
	.then((alive) => {
		if (!alive) {
			console.error(`No heartbeat from the "${queueName}" worker`);
		}
		client.disconnect();
		process.exit(alive ? 0 : 1);
	})
	.catch((err) => {
		console.error(`Health check for "${queueName}" failed: ${(err as Error).message}`);
		client.disconnect();
		process.exit(1);
	});
