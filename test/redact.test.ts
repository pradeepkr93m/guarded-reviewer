import { describe, expect, it } from "vitest";
import { ibanValid, luhnValid, redact, Redactor } from "../src/redact.js";

describe("luhn", () => {
  it("accepts well-known test PANs", () => {
    for (const pan of ["4242424242424242", "5555555555554444", "378282246310005", "6011111111111117"]) {
      expect(luhnValid(pan)).toBe(true);
    }
  });
  it("rejects a PAN with one digit changed", () => {
    expect(luhnValid("4242424242424241")).toBe(false);
  });
});

describe("PAN redaction", () => {
  it("redacts plain, spaced and dashed card numbers", () => {
    const { text, report } = redact(
      'log.info("card", "4242424242424242"); pan="5555 5555 5555 4444"; amex=3782-822463-10005',
    );
    expect(text).not.toMatch(/4242424242424242|5555 5555 5555 4444|3782-822463-10005/);
    expect(report.counts.PAN).toBe(3);
  });

  it("leaves Luhn-invalid digit runs (order ids, amounts) alone", () => {
    const input = "order_id=4242424242424241 amount_minor=1999 ts=2026-12-22";
    expect(redact(input).text).toBe(input);
  });

  it("does not treat repeated digits as a PAN", () => {
    const input = "const zeros = 0000000000000000;";
    expect(redact(input).text).toBe(input);
  });

  it("uses a stable placeholder for the same PAN within a run", () => {
    const r = new Redactor();
    const a = r.redact("first 4111111111111111");
    const b = r.redact("again 4111111111111111");
    expect(a).toBe("first [REDACTED_PAN_1]");
    expect(b).toBe("again [REDACTED_PAN_1]");
  });
});

describe("contact data", () => {
  it("redacts real-looking emails but keeps example.com", () => {
    const { text } = redact("to: jane.doe@acme-payments.io cc: dev@example.com");
    expect(text).toBe("to: [REDACTED_EMAIL_1] cc: dev@example.com");
  });

  it("redacts international and national phone formats", () => {
    const { text, report } = redact("call +44 7911 123456 or (415) 555-0100 or 020 7946 0958");
    expect(report.counts.PHONE).toBe(3);
    expect(text).not.toMatch(/7911|555-0100|7946/);
  });

  it("does not flag version numbers, ports or plain integers as phones", () => {
    const input = 'version "1.24.0" port 5432 retries=3 timeout_ms=30000 id 123456789';
    expect(redact(input).text).toBe(input);
  });
});

describe("secrets", () => {
  it("redacts provider API keys", () => {
    // Built by concatenation so secret scanners don't flag this test file.
    const keys = [
      "sk-ant-" + "api03-EXAMPLEnotARealKeyXyZ",
      "sk_" + "live_EXAMPLEnotARealKey00",
      "whsec_AbCdEfGhIjKlMnOpQrSt",
      "AKIAIOSFODNN7EXAMPLE",
      "ghp" + "_EXAMPLEnotARealTokenAbCdEfGhIjKlMnOp",
    ];
    for (const k of keys) {
      const { text, report } = redact(`key = ${JSON.stringify(k)}`);
      expect(text, k).not.toContain(k);
      expect(report.total, k).toBeGreaterThan(0);
    }
  });

  it("redacts JWTs", () => {
    const jwt =
      "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIiwibmFtZSI6IkpvaG4ifQ.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c";
    const { text, report } = redact(`Authorization: ${jwt}`);
    expect(text).not.toContain(jwt);
    expect(report.counts.JWT).toBe(1);
  });

  it("redacts the value of secret-looking assignments, keeps the name", () => {
    const { text } = redact(`DB_PASSWORD="hunter2hunter2"`);
    expect(text).toBe(`DB_PASSWORD="[REDACTED_SECRET_ASSIGNMENT_1]"`);
  });

  it("does not redact env-var lookups", () => {
    const input = "const apiKey = process.env.PSP_API_KEY;";
    expect(redact(input).text).toBe(input);
  });

  it("redacts bearer tokens", () => {
    const { text } = redact("curl -H 'Authorization: Bearer abc123def456ghi789jkl'");
    expect(text).toContain("Bearer [REDACTED_SECRET_ASSIGNMENT_1]");
  });

  it("blanks multi-line PEM private keys but keeps line count", () => {
    const pem = [
      "+-----BEGIN RSA PRIVATE KEY-----",
      "+MIIEowIBAAKCAQEAu1SU1LfVLPHCozMxH2Mo4lgOEePzNm0tRgeLezV6ffAt0gun",
      "+VTLw7onLRnrq0/IzW7yWR7QkrmBL7jTKEn5u+qKhbwKfBstIs+bMY2Zkp18gnTxK",
      "+-----END RSA PRIVATE KEY-----",
    ].join("\n");
    const out = redact(pem).text;
    expect(out.split("\n")).toHaveLength(4);
    expect(out).not.toMatch(/MIIE|VTLw/);
  });
});

describe("IBAN", () => {
  it("validates and redacts IBANs", () => {
    expect(ibanValid("GB82WEST12345698765432")).toBe(true);
    const { text } = redact("payout to GB82 WEST 1234 5698 7654 32 today");
    expect(text).toBe("payout to [REDACTED_IBAN_1] today");
  });
});

describe("structure", () => {
  it("never changes the number of lines", () => {
    const input = "a 4242424242424242\nb jane@acme.io\n\nc +44 7911 123456\n";
    expect(redact(input).text.split("\n")).toHaveLength(input.split("\n").length);
  });
});
