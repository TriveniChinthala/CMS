import "./helpers/loadTestEnv.js";
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  allowedMethods,
  decideMfaFromState,
  generateTotpSecret,
  isUntrustworthyIp,
  normalizeClientIp,
  overlappingMethods,
  parseMfaMethod,
  totpNow,
  totpOtpauthUrl,
  validateSecurityText,
  verifyTotp,
  loginCountRequiresMfa,
  parseLoginCountLimit,
  type MfaMethod,
  type MfaSettings,
} from "../src/services/mfa.js";

const settings = (over: Partial<MfaSettings> = {}): MfaSettings => ({
  enabled: true,
  allow_email_otp: true,
  allow_authenticator_app: false,
  allow_security_text: false,
  max_registered_ips: 10,
  login_count_mfa_enabled: false,
  login_count_mfa_limit: 5,
  updated_at: null,
  ...over,
});

describe("MFA allowedMethods", () => {
  it("returns only flags that are on", () => {
    assert.deepEqual(allowedMethods(settings()), ["email_otp"]);
    assert.deepEqual(
      allowedMethods(settings({ allow_authenticator_app: true, allow_security_text: true })),
      ["email_otp", "totp", "security_text"],
    );
    assert.deepEqual(
      allowedMethods(settings({ allow_email_otp: false })),
      [],
    );
  });
});

describe("MFA parseMfaMethod", () => {
  it("accepts known methods and rejects others", () => {
    assert.equal(parseMfaMethod("email_otp"), "email_otp");
    assert.equal(parseMfaMethod("totp"), "totp");
    assert.equal(parseMfaMethod("security_text"), "security_text");
    assert.equal(parseMfaMethod("sms"), null);
    assert.equal(parseMfaMethod(""), null);
  });
});

describe("MFA security text validation", () => {
  it("enforces length bounds", () => {
    assert.equal(validateSecurityText("short"), "too_short");
    assert.equal(validateSecurityText("longenough"), null);
    assert.equal(validateSecurityText("x".repeat(129)), "too_long");
  });
});

describe("MFA TOTP", () => {
  it("generates a base32 secret and verifies the current code", () => {
    const secret = generateTotpSecret();
    assert.match(secret, /^[A-Z2-7]+$/);
    assert.equal(secret.length >= 16, true);
    const code = totpNow(secret);
    assert.match(code, /^\d{6}$/);
    assert.equal(verifyTotp(secret, code), true);
    assert.equal(verifyTotp(secret, "000000"), false);
    assert.equal(verifyTotp(secret, "abc"), false);
  });

  it("builds an otpauth URL the authenticator app can scan", () => {
    const url = totpOtpauthUrl("user@example.com", "JBSWY3DPEHPK3PXP");
    assert.match(url, /^otpauth:\/\/totp\//);
    assert.match(url, /secret=JBSWY3DPEHPK3PXP/);
    assert.match(url, /user%40example.com/);
  });
});

describe("MFA overlappingMethods", () => {
  it("keeps only methods that are still allowed", () => {
    const enrolled: MfaMethod[] = ["email_otp", "totp"];
    assert.deepEqual(overlappingMethods(enrolled, ["totp"]), ["totp"]);
    assert.deepEqual(overlappingMethods(enrolled, ["email_otp", "security_text"]), ["email_otp"]);
    assert.deepEqual(overlappingMethods(["email_otp"], ["totp"]), []);
  });
});

describe("MFA decideMfaFromState", () => {
  it("skips when MFA is off", () => {
    assert.deepEqual(
      decideMfaFromState({
        enabled: false,
        allowed: ["totp"],
        enrolled: ["email_otp"],
        trustedIp: false,
      }),
      { kind: "skip" },
    );
  });

  it("skips when MFA is on but no methods are allowed", () => {
    assert.deepEqual(
      decideMfaFromState({
        enabled: true,
        allowed: [],
        enrolled: ["email_otp"],
        trustedIp: true,
      }),
      { kind: "skip" },
    );
  });

  it("requires setup when the user has no enrolled method", () => {
    assert.deepEqual(
      decideMfaFromState({
        enabled: true,
        allowed: ["email_otp"],
        enrolled: [],
        trustedIp: false,
      }),
      { kind: "challenge", purpose: "setup", methods: ["email_otp"] },
    );
  });

  it("requires setup on a trusted IP when admin switched away from the enrolled method", () => {
    assert.deepEqual(
      decideMfaFromState({
        enabled: true,
        allowed: ["totp"],
        enrolled: ["email_otp"],
        trustedIp: true,
      }),
      { kind: "challenge", purpose: "setup", methods: ["totp"] },
    );
  });

  it("requires setup on a new IP when enrolled methods are no longer allowed", () => {
    assert.deepEqual(
      decideMfaFromState({
        enabled: true,
        allowed: ["totp"],
        enrolled: ["email_otp"],
        trustedIp: false,
      }),
      { kind: "challenge", purpose: "setup", methods: ["totp"] },
    );
  });

  it("skips a trusted IP when the user still has an allowed method", () => {
    assert.deepEqual(
      decideMfaFromState({
        enabled: true,
        allowed: ["email_otp", "totp"],
        enrolled: ["email_otp"],
        trustedIp: true,
      }),
      { kind: "skip" },
    );
  });

  it("challenges a new IP with overlapping methods only", () => {
    assert.deepEqual(
      decideMfaFromState({
        enabled: true,
        allowed: ["totp"],
        enrolled: ["email_otp", "totp"],
        trustedIp: false,
      }),
      { kind: "challenge", purpose: "challenge", methods: ["totp"] },
    );
  });

  it("challenges a trusted IP when the daily login limit is reached", () => {
    assert.deepEqual(
      decideMfaFromState({
        enabled: true,
        allowed: ["email_otp"],
        enrolled: ["email_otp"],
        trustedIp: true,
        forceChallenge: true,
      }),
      { kind: "challenge", purpose: "challenge", methods: ["email_otp"] },
    );
  });

  it("does not force a challenge when MFA is off", () => {
    assert.deepEqual(
      decideMfaFromState({
        enabled: false,
        allowed: ["email_otp"],
        enrolled: ["email_otp"],
        trustedIp: true,
        forceChallenge: true,
      }),
      { kind: "skip" },
    );
  });
});

describe("MFA daily login-count threshold", () => {
  it("skips for that user's first N known-network skips, then forces on N+1", () => {
    const limit = 5;
    for (let completed = 0; completed < limit; completed++) {
      assert.equal(loginCountRequiresMfa(completed, limit), false, `after ${completed} skips`);
    }
    assert.equal(loginCountRequiresMfa(5, limit), true);
    assert.equal(loginCountRequiresMfa(6, limit), true);
  });

  it("does not share one user's skip count with another user", () => {
    const limit = 5;
    const userASkips = 5;
    const userBSkips = 0;
    assert.equal(loginCountRequiresMfa(userASkips, limit), true);
    assert.equal(loginCountRequiresMfa(userBSkips, limit), false);
  });

  it("treats a limit of 1 as: first known-network skip allowed, second requires MFA", () => {
    assert.equal(loginCountRequiresMfa(0, 1), false);
    assert.equal(loginCountRequiresMfa(1, 1), true);
  });

  it("reads the Login Security limit from numbers or numeric strings, not booleans", () => {
    assert.equal(parseLoginCountLimit(5), 5);
    assert.equal(parseLoginCountLimit("5"), 5);
    assert.equal(parseLoginCountLimit(true, 5), 5);
    assert.equal(parseLoginCountLimit(undefined, 5), 5);
    assert.equal(parseLoginCountLimit(1, 5), 1);
  });
});

describe("MFA client IP trust", () => {
  it("normalizes IPv4-mapped, IPv6 loopback, brackets, and ports", () => {
    assert.equal(normalizeClientIp("::ffff:127.0.0.1"), "127.0.0.1");
    assert.equal(normalizeClientIp("::1"), "127.0.0.1");
    assert.equal(normalizeClientIp("[::1]"), "127.0.0.1");
    assert.equal(normalizeClientIp("  203.0.113.10 "), "203.0.113.10");
    assert.equal(normalizeClientIp("203.0.113.10:51234"), "203.0.113.10");
    assert.equal(normalizeClientIp("::ffff:203.0.113.10"), "203.0.113.10");
  });

  it("rejects only unattributable addresses, not loopback", () => {
    assert.equal(isUntrustworthyIp("unknown"), true);
    assert.equal(isUntrustworthyIp(""), true);
    assert.equal(isUntrustworthyIp("0.0.0.0"), true);
    assert.equal(isUntrustworthyIp("127.0.0.1"), false);
    assert.equal(isUntrustworthyIp("::1"), false);
    assert.equal(isUntrustworthyIp("203.0.113.10"), false);
  });
});
