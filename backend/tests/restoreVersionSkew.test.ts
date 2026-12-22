/**
 * A pg_restore newer than the server (client 17+, server 16) sends `SET transaction_timeout`, which the server does
 * not know. pg_restore skips it, finishes the restore and exits 1. That must not count as a failed restore, while any
 * other error must. These cases need no database or pg tools, so they run everywhere (the round trip in
 * backupRestore.test.ts is skipped without the binaries).
 */
import "./helpers/loadTestEnv.js";
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { onlyUnknownSettingErrors } from "../scripts/restore-db.js";

// pg_restore's output as seen in CI (client newer than the postgres:16 server).
const TIMEOUT_ERROR = [
  'pg_restore: error: could not execute query: ERROR:  unrecognized configuration parameter "transaction_timeout"',
  "Command was: SET transaction_timeout = 0;",
].join("\n");

describe("restore: a pg_restore newer than the server", () => {
  it("accepts a restore whose only error is the unknown transaction_timeout setting", () => {
    const stderr = `${TIMEOUT_ERROR}\npg_restore: warning: errors ignored on restore: 1`;
    assert.equal(onlyUnknownSettingErrors(stderr), true);
  });

  it("accepts the same error reported twice, when the count says two", () => {
    const stderr = `${TIMEOUT_ERROR}\n${TIMEOUT_ERROR}\npg_restore: warning: errors ignored on restore: 2`;
    assert.equal(onlyUnknownSettingErrors(stderr), true);
  });

  it("is a failure when there is any other error next to it", () => {
    const stderr = [
      TIMEOUT_ERROR,
      'pg_restore: error: could not execute query: ERROR:  relation "documents" already exists',
      "pg_restore: warning: errors ignored on restore: 2",
    ].join("\n");
    assert.equal(onlyUnknownSettingErrors(stderr), false);
  });

  it("is a failure when pg_restore skipped more errors than the ones seen", () => {
    const stderr = `${TIMEOUT_ERROR}\npg_restore: warning: errors ignored on restore: 3`;
    assert.equal(onlyUnknownSettingErrors(stderr), false);
  });

  it("is a failure for another unknown setting, and for output with no error or no count", () => {
    const other = 'pg_restore: error: could not execute query: ERROR:  unrecognized configuration parameter "no_such_setting"\npg_restore: warning: errors ignored on restore: 1';
    assert.equal(onlyUnknownSettingErrors(other), false);
    assert.equal(onlyUnknownSettingErrors(""), false);
    assert.equal(onlyUnknownSettingErrors("pg_restore: error: connection to server failed"), false);
    assert.equal(onlyUnknownSettingErrors(TIMEOUT_ERROR), false, "no 'errors ignored' count to check against");
  });
});
