import test from "node:test";
import assert from "node:assert/strict";

const { isTlsCertError, isStaleSocketError } = await import("../../open-sse/utils/proxyFetch.js");

// The classification decides two different retry policies: a TLS/certificate
// failure is a proxy fault (re-route, do not replay), a stale socket is worth a
// fresh-connection replay. Getting these crossed either replays doomed requests
// or blackholes healthy proxies.
test("proxyFetch error classification", async (t) => {
  await t.test("certificate failures classify as TLS errors", () => {
    const codes = [
      "CERT_HAS_EXPIRED",
      "CERT_NOT_YET_VALID",
      "DEPTH_ZERO_SELF_SIGNED_CERT",
      "SELF_SIGNED_CERT_IN_CHAIN",
      "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
      "ERR_TLS_CERT_ALTNAME_INVALID",
      "HOSTNAME_MISMATCH",
      "ERR_SSL_WRONG_VERSION_NUMBER",
      "ERR_OSSL_X509_V_ERR",
      "CERT_UNTRUSTED",
      "ERR_TLS_CERT_SIGNATURE_ALGORITHM_UNSUPPORTED",
    ];
    for (const code of codes) {
      const err = new Error(code);
      err.code = code;
      assert.equal(isTlsCertError(err), true, `${code} should be a TLS error`);
    }
    // undici nests the transport error under cause
    const nested = new Error("fetch failed");
    nested.cause = Object.assign(new Error("certificate has expired"), { code: "CERT_HAS_EXPIRED" });
    assert.equal(isTlsCertError(nested), true);
  });

  await t.test("certificate failures reported only as text still classify", () => {
    assert.equal(isTlsCertError(new Error("unable to verify the first certificate")), true);
    assert.equal(isTlsCertError(new Error("self signed certificate in certificate chain")), true);
    assert.equal(isTlsCertError(new Error("certificate has expired")), true);
  });

  await t.test("ordinary transport failures are not TLS errors", () => {
    for (const code of ["ECONNRESET", "ECONNREFUSED", "ETIMEDOUT", "UND_ERR_SOCKET", "ENOTFOUND"]) {
      const err = new Error(code);
      err.code = code;
      assert.equal(isTlsCertError(err), false, `${code} must not be treated as a certificate problem`);
    }
    assert.equal(isTlsCertError(null), false);
  });

  await t.test("a TLS failure is never replayed as a stale socket", () => {
    const err = Object.assign(new Error("certificate has expired"), { code: "CERT_HAS_EXPIRED" });
    assert.equal(isStaleSocketError(err), false);
  });

  await t.test("a reset socket is still replayable", () => {
    const err = Object.assign(new Error("socket hang up"), { code: "ECONNRESET" });
    assert.equal(isStaleSocketError(err), true);
  });

  await t.test("an aborted request is never replayed", () => {
    const err = new Error("aborted");
    err.name = "AbortError";
    assert.equal(isStaleSocketError(err), false);
  });
});
