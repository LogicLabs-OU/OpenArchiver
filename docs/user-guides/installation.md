# Installation Guide

This guide will walk you through setting up Open Archiver using Docker Compose. This is the recommended method for deploying the application.

## Prerequisites

- [Docker](https://docs.docker.com/get-docker/) and [Docker Compose](https://docs.docker.com/compose/install/) installed on your server or local machine.
- A server or local machine with at least 4GB of RAM (2GB of RAM if you use external Postgres, Redis (Valkey) and Meilisearch instances).
- [Git](https://git-scm.com/book/en/v2/Getting-Started-Installing-Git) installed on your server or local machine.

## 1. Clone the Repository

First, clone the Open Archiver repository to your machine:

```bash
git clone https://github.com/LogicLabs-OU/OpenArchiver.git
cd OpenArchiver
```

## 2. Create a Directory for Local Storage

> This is only required if you want to use local storage to store archived email and attachments. If you plan to use S3 for data storage, you can skip this step.

Before configuring the application, you should create a directory on your host machine where Open Archiver will store its data (such as emails and attachments in case of using local storage for data storage). Manually creating this directory helps prevent potential permission issues.

Foe examples, you can use this path `/var/data/open-archiver`.

Run the following commands to create the directory and set the correct permissions:

```bash
sudo mkdir -p /var/data/open-archiver
sudo chown -R $(id -u):$(id -g) /var/data/open-archiver
```

This ensures the directory is owned by your current user, which is necessary for the application to have write access. You will set this path in your `.env` file in the next step.

## 3. Configure Your Environment

The application is configured using environment variables. You'll need to create a `.env` file to store your configuration.

Copy the example environment file for Docker:

```bash
cp .env.example .env
```

Now, open the `.env` file in a text editor and customize the settings.

### Key Configuration Steps

1.  **Set the Storage Path**: Find the `STORAGE_LOCAL_ROOT_PATH` variable and set it to the path you just created.

    ```env
    STORAGE_LOCAL_ROOT_PATH=/var/data/open-archiver
    ```

2.  **Secure Your Instance**: You must change the following placeholder values to secure your instance:

- `POSTGRES_PASSWORD`: A strong, unique password for the database.
- `REDIS_PASSWORD`: A strong, unique password for the Valkey/Redis service.
- `MEILI_MASTER_KEY`: A complex key for Meilisearch.
- `JWT_SECRET`: A long, random string for signing authentication tokens.
- `ENCRYPTION_KEY`: A 32-byte hex string for encrypting sensitive data in the database. You can generate one with the following command:
    ```bash
    openssl rand -hex 32
    ```
- `STORAGE_ENCRYPTION_KEY`: **(Optional but Recommended)** A 32-byte hex string for encrypting emails and attachments at rest. If this key is not provided, storage encryption will be disabled. You can generate one with:
    ```bash
    openssl rand -hex 32
    ```

### Storage Configuration

By default, the Docker Compose setup uses local filesystem storage, which is persisted using a Docker volume named `archiver-data`. This is suitable for most use cases.

If you want to use S3-compatible object storage, change the `STORAGE_TYPE` to `s3` and fill in your S3 credentials (`STORAGE_S3_*` variables). When `STORAGE_TYPE` is set to `local`, the S3-related variables are not required.

### Using External Services

For convenience, the `docker-compose.yml` file includes services for PostgreSQL, Valkey (Redis), and Meilisearch. However, you can use your own external or managed instances for these services.

To do so:

1.  **Update your `.env` file**: Change the host, port, and credential variables to point to your external service instances. For example, you would update `DATABASE_URL`, `REDIS_HOST`, and `MEILI_HOST`.
2.  **Modify `docker-compose.yml`**: Remove or comment out the service definitions for `postgres`, `valkey`, and `meilisearch` from your `docker-compose.yml` file.

This will configure the Open Archiver application to connect to your services instead of starting the default ones.

### Environment Variable Reference

Here is a complete list of environment variables available for configuration:

#### Application Settings

| Variable                      | Description                                                                                                                                                                                                                                                                                                                                            | Default Value           |
| ----------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------- |
| `NODE_ENV`                    | The application environment.                                                                                                                                                                                                                                                                                                                           | `development`           |
| `PORT_BACKEND`                | The port for the backend service.                                                                                                                                                                                                                                                                                                                      | `4000`                  |
| `PORT_FRONTEND`               | The port for the frontend service.                                                                                                                                                                                                                                                                                                                     | `3000`                  |
| `APP_URL`                     | The public-facing URL of your application. This is used by the backend to configure CORS.                                                                                                                                                                                                                                                              | `http://localhost:3000` |
| `ORIGIN`                      | Used by the SvelteKit Node adapter to determine the server's public-facing URL. It should always be set to the value of `APP_URL` (e.g., `ORIGIN=$APP_URL`).                                                                                                                                                                                           | `http://localhost:3000` |
| `SYNC_FREQUENCY`              | The frequency of continuous email syncing. See [cron syntax](https://crontab.guru/) for more details.                                                                                                                                                                                                                                                  | `* * * * *`             |
| `ALL_INCLUSIVE_ARCHIVE`       | Set to `true` to include all emails, including Junk and Trash folders, in the email archive.                                                                                                                                                                                                                                                           | `false`                 |
| `ARCHIVE_DRAFTS`              | Archive unsent drafts from live mailboxes. Off by default; file imports always include them.                                                                                                                                                                                                                                                           | `false`                 |
| `PDF_PARSE_TIMEOUT_MS`        | Timeout (in ms) for the built-in PDF text extractor during indexing. A malformed PDF is given up on after this so it can't stall the indexing worker. Only applies when `TIKA_URL` is not set.                                                                                                                                                         | `20000`                 |
| `PDF_PARSE_HEAP_BUDGET_RATIO` | How much of the process heap (between 0 and 1) a single PDF parse may grow the heap by before it is abandoned during indexing. Stops a pathological PDF from exhausting the indexing worker's memory before the timeout fires. Measured against each parse's own starting point, not the absolute heap level. Only applies when `TIKA_URL` is not set. | `0.25`                  |
| `LOG_LEVEL`                   | Minimum severity of logs to emit. Set to `debug` for verbose per-tick scheduler and per-message ingestion logs; routine logs are quiet at `info`.                                                                                                                                                                                                      | `info`                  |

#### Docker Compose Service Configuration

These variables are used by `docker-compose.yml` to configure the services.

| Variable                           | Description                                                                                                                                                       | Default Value                                            |
| ---------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------- |
| `POSTGRES_DB`                      | The name of the PostgreSQL database.                                                                                                                              | `open_archive`                                           |
| `POSTGRES_USER`                    | The username for the PostgreSQL database.                                                                                                                         | `admin`                                                  |
| `POSTGRES_PASSWORD`                | The password for the PostgreSQL database.                                                                                                                         | `password`                                               |
| `DATABASE_URL`                     | The connection URL for the PostgreSQL database.                                                                                                                   | `postgresql://admin:password@postgres:5432/open_archive` |
| `MEILI_MASTER_KEY`                 | The master key for Meilisearch.                                                                                                                                   | `aSampleMasterKey`                                       |
| `MEILI_HOST`                       | The host for the Meilisearch service.                                                                                                                             | `http://meilisearch:7700`                                |
| `MEILI_INDEXING_BATCH`             | The number of email ids per indexing job. Queue granularity, not a memory setting.                                                                                | `500`                                                    |
| `MEILI_INDEXING_CHUNK`             | Documents built and sent to Meilisearch at a time. Lower this if the indexing worker runs out of memory.                                                          | `25`                                                     |
| `INDEXING_MAX_TEXT_BYTES`          | Maximum extracted text kept per attachment and per email body, in bytes.                                                                                          | `1000000`                                                |
| `INDEXING_PARSE_TIMEOUT_MS`        | Base time to parse one email for indexing, plus 2 s per MB. A longer parse counts as a failed attempt.                                                            | `60000`                                                  |
| `INDEXING_WORKER_MAX_OLD_SPACE_MB` | Heap ceiling for the indexing worker, in MB.                                                                                                                      | `2048`                                                   |
| `SKIP_MIGRATIONS`                  | Set to `true` to stop a container from running database migrations on start. Used by `docker-compose.workers.yml`, where a dedicated `migrate` service runs them. | `false`                                                  |
| `REDIS_HOST`                       | The host for the Valkey (Redis) service.                                                                                                                          | `valkey`                                                 |
| `REDIS_PORT`                       | The port for the Valkey (Redis) service.                                                                                                                          | `6379`                                                   |
| `REDIS_USER`                       | Redis username. Leave empty unless your Redis/Valkey has ACL users configured.                                                                                    |                                                          |
| `REDIS_PASSWORD`                   | The password for the Valkey (Redis) service.                                                                                                                      | `defaultredispassword`                                   |
| `REDIS_TLS_ENABLED`                | Enable or disable TLS for Redis.                                                                                                                                  | `false`                                                  |

#### Storage Settings

| Variable                       | Description                                                                                                 | Default Value             |
| ------------------------------ | ----------------------------------------------------------------------------------------------------------- | ------------------------- |
| `STORAGE_TYPE`                 | The storage backend to use (`local` or `s3`).                                                               | `local`                   |
| `BODY_SIZE_LIMIT`              | The maximum request body size for uploads. Can be a number in bytes or a string with a unit (e.g., `100M`). | `100M`                    |
| `STORAGE_LOCAL_ROOT_PATH`      | The root path for Open Archiver app data.                                                                   | `/var/data/open-archiver` |
| `STORAGE_S3_ENDPOINT`          | The endpoint for S3-compatible storage (required if `STORAGE_TYPE` is `s3`).                                |                           |
| `STORAGE_S3_BUCKET`            | The bucket name for S3-compatible storage (required if `STORAGE_TYPE` is `s3`).                             |                           |
| `STORAGE_S3_ACCESS_KEY_ID`     | The access key ID for S3-compatible storage (required if `STORAGE_TYPE` is `s3`).                           |                           |
| `STORAGE_S3_SECRET_ACCESS_KEY` | The secret access key for S3-compatible storage (required if `STORAGE_TYPE` is `s3`).                       |                           |
| `STORAGE_S3_REGION`            | The region for S3-compatible storage (required if `STORAGE_TYPE` is `s3`).                                  |                           |
| `STORAGE_S3_FORCE_PATH_STYLE`  | Force path-style addressing for S3 (optional).                                                              | `false`                   |
| `STORAGE_ENCRYPTION_KEY`       | A 32-byte hex string for AES-256 encryption of files at rest. If not set, files will not be encrypted.      |                           |

#### Security & Authentication

| Variable                         | Description                                                                                                                                                                         | Default Value                              |
| -------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------ |
| `ENABLE_DELETION`                | Enable or disable deletion of emails and ingestion sources. If this option is not set, or is set to any value other than `true`, deletion will be disabled for the entire instance. | `false`                                    |
| `JWT_SECRET`                     | A secret key for signing JWT tokens.                                                                                                                                                | `a-very-secret-key-that-you-should-change` |
| `JWT_EXPIRES_IN`                 | The expiration time for JWT tokens.                                                                                                                                                 | `7d`                                       |
| ~~`SUPER_API_KEY`~~ (Deprecated) | An API key with super admin privileges. (The SUPER_API_KEY is deprecated since v0.3.0 after we roll out the role-based access control system.)                                      |                                            |
| `RATE_LIMIT_WINDOW_MS`           | The window in milliseconds for which API requests are checked.                                                                                                                      | `900000` (15 minutes)                      |
| `RATE_LIMIT_MAX_REQUESTS`        | The maximum number of API requests allowed from an IP within the window.                                                                                                            | `100`                                      |
| `ENCRYPTION_KEY`                 | A 32-byte hex string for encrypting sensitive data in the database.                                                                                                                 |                                            |

#### Apache Tika Integration

| Variable           | Description                                                                                                                                                                                    | Default Value      |
| ------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------ |
| `TIKA_URL`         | Optional. The URL of an Apache Tika server for advanced text extraction from attachments. If not set, the application falls back to built-in parsers for PDF, Word, and Excel files.           | `http://tika:9998` |
| `TIKA_API_VERSION` | Optional. `3` or `4`. Tika 3.x and 4.x are both supported and the version is normally read from the server's `/version` endpoint on first use; set this only when a proxy hides that endpoint. | detected           |

#### Enterprise Settings

> These variables are only applicable to the **Open Archiver Enterprise** edition. They have no effect on the open-source version.

##### License

| Variable         | Description                                                                                                                                                                                                                                              | Default Value |
| ---------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------- |
| `OA_LICENSE_KEY` | Your Enterprise license key (JWT). Can be provided as an environment variable or placed as a `license.jwt` file alongside the compiled backend. If neither is present, all enterprise features will be disabled and a warning will be logged at startup. |               |

##### Retention Policy Lifecycle

| Variable               | Description                                                                                                                                                                                                                                       | Default Value |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------- |
| `RETENTION_BATCH_SIZE` | The number of archived emails to evaluate per batch during the daily lifecycle scan. The lifecycle worker runs once per day and pages through the entire archive in batches of this size. Adjust based on your server's available memory and CPU. | `100`         |

##### SMTP Journaling

> These variables configure the embedded SMTP server used by the **Journaling** module to receive journal reports from corporate MTAs (Exchange, Microsoft 365, Postfix, etc.).

| Variable                               | Description                                                                                                                                                                                                                        | Default Value            |
| -------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------ |
| `SMTP_JOURNALING_PORT`                 | The port the embedded SMTP journaling listener binds to inside the container. Your MTA must be configured to deliver journal reports to this port. The `docker-compose.yml` file maps this port to the 25 host.                    | `2525`                   |
| `SMTP_JOURNALING_DOMAIN`               | The domain used to generate unique routing addresses for each journaling source (e.g., `journal-abc12345@<domain>`). Set this to the domain or subdomain whose MX record points to your Open Archiver server.                      | `journal.yourdomain.com` |
| `JOURNAL_QUEUE_BACKPRESSURE_THRESHOLD` | The maximum number of waiting jobs in the journal inbound queue before the SMTP listener starts returning `4xx` temporary failures. The MTA will automatically retry. This prevents unbounded queue growth if workers fall behind. | `10000`                  |
| `JOURNAL_WORKER_CONCURRENCY`           | The number of journaling worker threads that process inbound journal emails concurrently. Increase on servers with more CPU cores to handle high-volume journaling deployments.                                                    | `3`                      |

## 4. Run the Application

Once you have configured your `.env` file, you can start all the services using Docker Compose:

```bash
docker compose up -d
```

This command will:

- Pull the required Docker images for the frontend, backend, database, and other services.
- Create and start the containers in the background (`-d` flag).
- Create the persistent volumes for your data.

You can check the status of the running containers with:

```bash
docker compose ps
```

## 5. Access the Application

Once the services are running, you can access the Open Archiver web interface by navigating to `http://localhost:3000` in your web browser.

Upon first visit, you will be redirected to the `/setup` page where you can set up your admin account. Make sure you are the first person who accesses the instance.

If you are not redirected to the `/setup` page but instead see the login page, there might be something wrong with the database. Restart the service and try again.

Once you have signed in, you land on the dashboard, which summarizes the archive — total emails, storage used, recent ingestion activity, and top senders.

![Open Archiver dashboard](/screenshots/dashboard.png)

## 6. Next Steps

After successfully deploying and logging into Open Archiver, the next step is to configure your ingestion sources to start archiving emails.

- [Connecting to Google Workspace](./email-providers/google-workspace.md)
- [Connecting to Microsoft 365](./email-providers/microsoft-365.md)
- [Connecting to a Generic IMAP Server](./email-providers/imap.md)

## Updating Your Installation

To update your Open Archiver instance to the latest version, run the following commands:

```bash
# Pull the latest changes from the repository
git pull

# Pull the latest Docker images
docker compose pull

# Restart the services with the new images
docker compose up -d
```

## Running the Workers in Separate Containers

By default, the `open-archiver` container runs everything: the API, the frontend, the ingestion worker, the indexing worker, and the sync scheduler. That is the simplest setup and works well on a single server.

For larger archives you can move the workers into their own containers and scale them independently of the web app. The repository ships an override file, `docker-compose.workers.yml`, that does this. Start the stack with both files:

```bash
docker compose -f docker-compose.yml -f docker-compose.workers.yml up -d
```

This runs the following containers from the same image:

| Service            | What it runs                                                                    | Replicas     |
| ------------------ | ------------------------------------------------------------------------------- | ------------ |
| `migrate`          | Applies database migrations once, then exits. Every other service waits for it. | 1 (one-shot) |
| `open-archiver`    | The API and the frontend only.                                                  | 1            |
| `ingestion-worker` | Fetches email from your ingestion sources and stores it.                        | 1 or more    |
| `indexing-worker`  | Extracts text and sends emails to Meilisearch.                                  | 1 or more    |
| `sync-scheduler`   | Registers the periodic sync and index-reconcile jobs.                           | Exactly 1    |

To add workers, scale the services. Jobs are shared between replicas automatically through Valkey:

```bash
docker compose -f docker-compose.yml -f docker-compose.workers.yml up -d \
    --scale ingestion-worker=2 --scale indexing-worker=3
```

Things to keep in mind:

- **Storage:** with `STORAGE_TYPE=local`, every worker mounts the same `archiver-data` volume as the web app, so all containers must run on the same host. To spread workers across several hosts, use [S3 storage](#storage-settings).
- **Memory:** each worker replica uses its own memory budget. `INGESTION_WORKER_CONCURRENCY`, `INDEXING_WORKER_CONCURRENCY` and `INDEXING_WORKER_MAX_OLD_SPACE_MB` apply per replica.
- **Health checks:** worker containers report `healthy` while their worker is consuming its queue. Run `docker compose -f docker-compose.yml -f docker-compose.workers.yml ps` to see this.
- **Enterprise image:** set the `open-archiver` service's `command` in `docker-compose.workers.yml` to `["pnpm", "start:enterprise"]`.
- **Updating:** pass both `-f` options to `docker compose pull` and `docker compose up -d` as well.

## Deploying on Coolify

If you are deploying Open Archiver on [Coolify](https://coolify.io/), it is recommended to let Coolify manage the Docker networks for you. This can help avoid potential routing conflicts and simplify your setup.

To do this, you will need to make a small modification to your `docker-compose.yml` file.

### Modify `docker-compose.yml` for Coolify

1.  **Open your `docker-compose.yml` file** in a text editor.

2.  **Remove all `networks` sections** from the file. This includes the network configuration for each service and the top-level network definition.

    Specifically, you need to remove:
    - The `networks: - open-archiver-net` lines from the `open-archiver`, `postgres`, `valkey`, and `meilisearch` services.
    - The entire `networks:` block at the end of the file.

    Here is an example of what to remove from a service:

    ```diff
    services:
      open-archiver:
        image: logiclabshq/open-archiver:latest
        # ... other settings
    -   networks:
    -     - open-archiver-net
    ```

    And remove this entire block from the end of the file:

    ```diff
    - networks:
    -   open-archiver-net:
    -     driver: bridge
    ```

3.  **Save the modified `docker-compose.yml` file.**

By removing these sections, you allow Coolify to automatically create and manage the necessary networks, ensuring that all services can communicate with each other and are correctly exposed through Coolify's reverse proxy.

After making these changes, you can proceed with deploying your application on Coolify as you normally would.

## Where is my data stored (When using local storage and Docker)?

If you are using local storage to store your emails, based on your `docker-compose.yml` file, your data is being stored in what's called a "named volume" (`archiver-data`). That's why you're not seeing the files in the `./data/open-archiver` directory you created.

1.  **List all Docker volumes**:

Run this command to see all the volumes on your system:

```bash
docker volume ls
```

2.  **Identify the correct volume**:

Look through the list for a volume name that ends with `_archiver-data`. The part before that will be your project's directory name. For example, if your project is in a folder named `OpenArchiver`, the volume will be `openarchiver_archiver-data` But it can be a randomly generated hash.

3.  **Inspect the correct volume**:

Once you've identified the correct volume name, use it in the `inspect` command. For example:

```bash
docker volume inspect <your_volume_name_here>
```

This will give you the correct `Mountpoint` path where your data is being stored. It will look something like this (the exact path will vary depending on your system):

```json
{
	"CreatedAt": "2025-07-25T11:22:19Z",
	"Driver": "local",
	"Labels": {
		"com.docker.compose.config-hash": "---",
		"com.docker.compose.project": "---",
		"com.docker.compose.version": "2.38.2",
		"com.docker.compose.volume": "us8wwos0o4ok4go4gc8cog84_archiver-data"
	},
	"Mountpoint": "/var/lib/docker/volumes/us8wwos0o4ok4go4gc8cog84_archiver-data/_data",
	"Name": "us8wwos0o4ok4go4gc8cog84_archiver-data",
	"Options": null,
	"Scope": "local"
}
```

In this example, the data is located at `/var/lib/docker/volumes/us8wwos0o4ok4go4gc8cog84_archiver-data/_data`. You can then `cd` into that directory to see your files.

### To save data to a specific folder

To save the data to a specific folder on your machine, you'll need to make a change to your `docker-compose.yml`. You need to switch from a named volume to a "bind mount".

Here’s how you can do it:

1.  **Edit `docker-compose.yml`**:

Open the `docker-compose.yml` file and find the `open-archiver` service. You're going to change the `volumes` section.

**Change this:**

```yaml
services:
    open-archiver:
    # ... other config
    volumes:
        - archiver-data:/var/data/open-archiver
```

**To this:**

```yaml
services:
    open-archiver:
    # ... other config
    volumes:
        - ./data/open-archiver:/var/data/open-archiver
```

You'll also want to remove the `archiver-data` volume definition at the bottom of the file, since it's no longer needed.

**Remove this whole block:**

```yaml
volumes:
    # ... other volumes
    archiver-data:
        driver: local
```

2.  **Restart your containers**:

After you've saved the changes, run the following command in your terminal to apply them. The `--force-recreate` flag will ensure the container is recreated with the new volume settings.

```bash
docker-compose up -d --force-recreate
```

After this, any new data will be saved directly into the `./data/open-archiver` folder in your project directory.
