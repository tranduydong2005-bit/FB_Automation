import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { after, before, describe, it } from 'node:test';
import pg from 'pg';
import { PgBoss } from 'pg-boss';
import {
  assertTestDatabaseAllowed,
  resolveTargetDatabaseName,
} from '../../scripts/migrate.mjs';
import { createPgBossDbAdapter, withTransaction } from '../../src/infra/db.mjs';
import {
  QUEUE_DEFINITIONS,
  QUEUE_NAMES,
  markTargetNeedsReconcileOnTimeout,
  verifyQueuesReady,
} from '../../src/infra/queue.mjs';

const TEST_SCHEMA = 'pgboss_poc_test';
const UNINSTALLED_SCHEMA = 'pgboss_uninstalled_poc';
const QUEUE_NAME = QUEUE_NAMES.POST_PUBLISH_PAGE;

describe('pg-boss@12.38.2 PoC (Phần A): adapter pool.query (migrate/schedule/supervise) + boss.work() in-tx complete+send + timeout needs_reconcile', () => {
  let pool;
  let workerBoss;
  let apiBoss;
  let testUserId;
  let testPageId;
  let testPostId;

  before(async () => {
    const dbName = resolveTargetDatabaseName({
      database: process.env.PGDATABASE || 'fb_automation_test',
    });
    assertTestDatabaseAllowed(dbName);

    pool = new pg.Pool({
      database: dbName,
      max: 10,
    });

    await pool.query(`DROP SCHEMA IF EXISTS ${TEST_SCHEMA} CASCADE`);
    await pool.query(`DROP SCHEMA IF EXISTS ${UNINSTALLED_SCHEMA} CASCADE`);

    const appPoolAdapter = createPgBossDbAdapter(pool);

    // 1. Test Worker khởi chạy thật với { db: adapter, migrate: true, schedule: true, supervise: true }
    workerBoss = new PgBoss({
      db: appPoolAdapter,
      schema: TEST_SCHEMA,
      migrate: true,
      createSchema: true,
      schedule: true,
      supervise: true,
      useListenNotify: false,
    });
    workerBoss.on('error', () => {});

    await workerBoss.start();

    for (const def of QUEUE_DEFINITIONS) {
      await workerBoss.createQueue(def.name, def.options);
    }

    // 2. API Server: migrate: false, schedule: false, supervise: false + verifyQueuesReady
    apiBoss = new PgBoss({
      db: appPoolAdapter,
      schema: TEST_SCHEMA,
      migrate: false,
      createSchema: false,
      schedule: false,
      supervise: false,
      useListenNotify: false,
    });
    apiBoss.on('error', () => {});
    await apiBoss.start();
    await verifyQueuesReady(apiBoss);

    // Chuẩn bị dữ liệu post_targets đúng tên cột của migrations/001_initial_schema.sql
    const suffix = crypto.randomUUID().slice(0, 8);
    const uRes = await pool.query(
      `INSERT INTO users (email, password_hash, full_name, role)
       VALUES ($1, 'scrypt$test', 'PoC Worker User', 'admin')
       RETURNING id`,
      [`poc_worker_${suffix}@example.com`]
    );
    testUserId = uRes.rows[0].id;

    const accRes = await pool.query(
      `INSERT INTO fb_connected_accounts (
         fb_user_id, connected_by_user_id, login_mode, encrypted_user_token,
         encryption_key_id, encryption_iv, encryption_auth_tag
       ) VALUES ($1, $2, 'business', 'enc', 'k1', 'iv', 'tag')
       RETURNING id`,
      [`fb_u_${suffix}`, testUserId]
    );

    const pRes = await pool.query(
      `INSERT INTO fb_pages (
         connected_account_id, fb_page_id, page_name, encrypted_page_token,
         encryption_key_id, encryption_iv, encryption_auth_tag
       ) VALUES ($1, $2, 'PoC Page', 'enc_p', 'k1', 'iv', 'tag')
       RETURNING id`,
      [accRes.rows[0].id, `fb_p_${suffix}`]
    );
    testPageId = pRes.rows[0].id;

    const postRes = await pool.query(
      `INSERT INTO posts (author_id, post_type, base_message, status, schedule_mode)
       VALUES ($1, 'text', 'PoC message', 'scheduled', 'internal')
       RETURNING id`,
      [testUserId]
    );
    testPostId = postRes.rows[0].id;
  });

  after(async () => {
    if (apiBoss) {
      await apiBoss.stop({ close: false, graceful: false });
    }
    if (workerBoss) {
      await workerBoss.stop({ close: false, graceful: false });
    }
    if (pool) {
      if (testUserId) {
        await pool.query(`DELETE FROM post_targets WHERE page_id = $1`, [testPageId]);
        await pool.query(`DELETE FROM posts WHERE author_id = $1`, [testUserId]);
        await pool.query(`DELETE FROM fb_pages WHERE id = $1`, [testPageId]);
        await pool.query(`DELETE FROM fb_connected_accounts WHERE connected_by_user_id = $1`, [
          testUserId,
        ]);
        await pool.query(`DELETE FROM users WHERE id = $1`, [testUserId]);
      }
      await pool.query(`DROP SCHEMA IF EXISTS ${TEST_SCHEMA} CASCADE`);
      await pool.query(`DROP SCHEMA IF EXISTS ${UNINSTALLED_SCHEMA} CASCADE`);
      await pool.end();
    }
  });

  it('1. Rollback DB transaction hủy luôn job vừa send() qua options.db', async () => {
    const client = await pool.connect();
    let jobIdInTx = null;
    try {
      await client.query('BEGIN');
      const txDb = {
        executeSql: (text, values) => client.query(text, values),
      };

      jobIdInTx = await apiBoss.send(
        QUEUE_NAME,
        { postTargetId: 'target-rollback-001' },
        { singletonKey: 'target-rollback-001', db: txDb }
      );
      assert.ok(jobIdInTx, 'send() trong transaction phải trả về UUID jobId');

      await client.query('ROLLBACK');
    } finally {
      client.release();
    }

    const jobAfterRollback = await apiBoss.getJobById(QUEUE_NAME, jobIdInTx);
    assert.equal(jobAfterRollback, null, 'Sau ROLLBACK, job không được tồn tại trong pgboss.job');
  });

  it('2. boss.work() thật: handler tự complete() rồi send() job retry mới trong cùng transaction (không lỗi, không hoàn tất đôi, giữ đúng singletonKey)', async () => {
    // Tạo post_target thật với cột scheduled_for, status = 'scheduled'
    const targetRes = await pool.query(
      `INSERT INTO post_targets (
         post_id, page_id, rendered_message, content_hash, schedule_mode,
         scheduled_for, status, idempotency_key, is_dry_run
       ) VALUES ($1, $2, 'Hello Boss Work', $3, 'internal', NOW(), 'scheduled', $4, TRUE)
       RETURNING id`,
      [
        testPostId,
        testPageId,
        'a'.repeat(64),
        `idem_${crypto.randomUUID()}`,
      ]
    );
    const targetId = targetRes.rows[0].id;

    const workerErrors = [];
    const onWorkerError = (err) => workerErrors.push(err);
    workerBoss.on('error', onWorkerError);

    let firstJobId = null;
    let secondJobId = null;
    let handlerSettledPromiseResolve;
    const handlerSettledPromise = new Promise((resolve) => {
      handlerSettledPromiseResolve = resolve;
    });

    await workerBoss.work(
      QUEUE_NAME,
      { pollingIntervalSeconds: 0.5, batchSize: 1 },
      async ([job]) => {
        if (job.data?.postTargetId !== targetId) {
          return { ignored: true };
        }

        // Trong cùng DB transaction: cập nhật post_targets (status='failed_retryable', last_error_category='RATE_LIMIT_OR_BUC'),
        // gọi workerBoss.complete(QUEUE_NAME, job.id, ..., { db: txDb }) và workerBoss.send(QUEUE_NAME, ..., { singletonKey: targetId, startAfter: 60, db: txDb })
        await withTransaction(pool, async (client, txDb) => {
          await client.query(
            `UPDATE post_targets
             SET status = 'failed_retryable',
                 attempt_count = attempt_count + 1,
                 next_retry_at = NOW() + INTERVAL '60 seconds',
                 last_error_category = 'RATE_LIMIT_OR_BUC',
                 last_error_message = 'Simulated 80001 cooldown'
             WHERE id = $1`,
            [targetId]
          );

          await workerBoss.complete(
            QUEUE_NAME,
            job.id,
            { rescheduledInTx: true },
            { db: txDb }
          );

          secondJobId = await workerBoss.send(
            QUEUE_NAME,
            { postTargetId: targetId, attempt: 2 },
            { singletonKey: targetId, startAfter: 60, db: txDb }
          );
          assert.ok(
            secondJobId,
            'Trong cùng transaction của boss.work(), sau khi complete() phải send() được job mới cùng singletonKey'
          );
        });

        handlerSettledPromiseResolve({
          handledJobId: job.id,
          retryJobId: secondJobId,
        });
        return { handlerReturnAfterManualComplete: true };
      }
    );

    firstJobId = await apiBoss.send(
      QUEUE_NAME,
      { postTargetId: targetId, attempt: 1 },
      { singletonKey: targetId }
    );
    assert.ok(firstJobId, 'Phải gửi được job đầu tiên');

    const settled = await handlerSettledPromise;
    // Chờ thêm 100ms để vòng #processJobs bên ngoài của boss.work() chạy xong bước this.complete() hậu xử lý
    await new Promise((r) => setTimeout(r, 100));
    await workerBoss.offWork(QUEUE_NAME, { wait: true });
    workerBoss.off('error', onWorkerError);

    assert.equal(settled.handledJobId, firstJobId);
    assert.equal(
      workerErrors.length,
      0,
      `boss.work() không được phát sinh lỗi khi handler tự complete() trong transaction: ${workerErrors.map((e) => e.message).join(', ')}`
    );

    // Kiểm tra job 1 giữ nguyên output của lần complete() trong transaction (không bị ghi đè hay lỗi hoàn tất đôi)
    const job1Record = await apiBoss.getJobById(QUEUE_NAME, firstJobId);
    assert.equal(job1Record.state, 'completed');
    assert.deepEqual(job1Record.output, { rescheduledInTx: true });

    // Kiểm tra job 2 đang ở trạng thái 'created' với đúng singletonKey = targetId
    const job2Record = await apiBoss.getJobById(QUEUE_NAME, secondJobId);
    assert.equal(job2Record.state, 'created');
    assert.equal(job2Record.singletonKey, targetId);

    // Gửi trùng cùng singletonKey khi job 2 đang 'created' phải bị chặn (trả về null)
    const dupSend = await apiBoss.send(
      QUEUE_NAME,
      { postTargetId: targetId, attempt: 'dup' },
      { singletonKey: targetId }
    );
    assert.equal(dupSend, null);
  });

  it('3. Handler bị abort do vượt quá expireInSeconds: đặt needs_reconcile=TRUE (STUCK_RECONCILE_UNCONFIRMED) và để stuck-publishing-reconcile xử lý, không retry thẳng', async () => {
    const postRes2 = await pool.query(
      `INSERT INTO posts (author_id, post_type, base_message, status, schedule_mode)
       VALUES ($1, 'video', 'PoC timeout video post', 'processing', 'internal')
       RETURNING id`,
      [testUserId]
    );
    const timeoutPostId = postRes2.rows[0].id;

    const targetRes = await pool.query(
      `INSERT INTO post_targets (
         post_id, page_id, rendered_message, content_hash, schedule_mode,
         scheduled_for, status, publishing_started_at, publishing_lease_expires_at,
         idempotency_key, is_dry_run
       ) VALUES (
         $1, $2, 'Timeout video upload', $3, 'internal',
         NOW(), 'publishing', NOW(), NOW() + INTERVAL '5 minutes',
         $4, TRUE
       )
       RETURNING id`,
      [
        timeoutPostId,
        testPageId,
        'b'.repeat(64),
        `idem_timeout_${crypto.randomUUID()}`,
      ]
    );
    const timeoutTargetId = targetRes.rows[0].id;

    let signalAbortedResolve;
    const signalAbortedPromise = new Promise((resolve) => {
      signalAbortedResolve = resolve;
    });

    await workerBoss.work(
      QUEUE_NAME,
      { pollingIntervalSeconds: 0.5, batchSize: 1 },
      async ([job]) => {
        if (job.data?.postTargetId !== timeoutTargetId) {
          return;
        }
        await new Promise((resolve) => {
          job.signal.addEventListener(
            'abort',
            async () => {
              await markTargetNeedsReconcileOnTimeout(
                pool,
                timeoutTargetId,
                'EXPIRE_IN_SECONDS_ABORT'
              );
              signalAbortedResolve(true);
              resolve();
            },
            { once: true }
          );
        });
      }
    );

    const timeoutJobId = await apiBoss.send(
      QUEUE_NAME,
      { postTargetId: timeoutTargetId },
      { singletonKey: timeoutTargetId, expireInSeconds: 1 }
    );
    assert.ok(timeoutJobId);

    const aborted = await signalAbortedPromise;
    assert.equal(aborted, true);
    await new Promise((r) => setTimeout(r, 100));
    await workerBoss.offWork(QUEUE_NAME, { wait: true });

    // Kiểm tra job đã chuyển sang state='failed' (vì retryLimit: 0, không tự retry mù)
    const timedOutJob = await apiBoss.getJobById(QUEUE_NAME, timeoutJobId);
    assert.equal(timedOutJob.state, 'failed');

    // Kiểm tra post_targets đã được đánh dấu needs_reconcile = TRUE và last_error_category = 'STUCK_RECONCILE_UNCONFIRMED'
    const dbCheck = await pool.query(
      `SELECT status, needs_reconcile, last_error_category
       FROM post_targets
       WHERE id = $1`,
      [timeoutTargetId]
    );
    assert.equal(dbCheck.rows[0].status, 'publishing');
    assert.equal(dbCheck.rows[0].needs_reconcile, true);
    assert.equal(dbCheck.rows[0].last_error_category, 'STUCK_RECONCILE_UNCONFIRMED');
  });

  it('4. API Server với migrate:false từ chối khởi động nếu Worker chưa cài schema pgboss', async () => {
    const appPoolAdapter = createPgBossDbAdapter(pool);
    const uninitializedApiBoss = new PgBoss({
      db: appPoolAdapter,
      schema: UNINSTALLED_SCHEMA,
      migrate: false,
      schedule: false,
      supervise: false,
      useListenNotify: false,
    });
    uninitializedApiBoss.on('error', () => {});

    await assert.rejects(
      async () => {
        await uninitializedApiBoss.start();
      },
      /pg-boss is not installed/,
      'migrate:false phải ném lỗi "pg-boss is not installed" khi schema chưa được Worker khởi tạo'
    );
  });
});
