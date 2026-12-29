/**
 * Zero-dependency AWS SigV4 R2/S3 request & presigned PUT URL signer.
 */
import { enc } from "../config.js";
import { toHex, sha256Hex, hmacRaw } from "../utils/crypto.js";

async function getSigningKey(secretKey, dateStamp, region, service = "s3") {
  const kDate = await hmacRaw("AWS4" + secretKey, dateStamp);
  const kRegion = await hmacRaw(kDate, region);
  const kService = await hmacRaw(kRegion, service);
  return hmacRaw(kService, "aws4_request");
}

function encodeS3Path(key) {
  return key
    .split("/")
    .map((seg) =>
      encodeURIComponent(seg).replace(/[!'()*]/g, (c) => "%" + c.charCodeAt(0).toString(16).toUpperCase())
    )
    .join("/");
}

function isoTimestamps(now = new Date()) {
  const iso = now.toISOString().replace(/[:-]|\.\d{3}/g, "");
  return { amzDate: iso, dateStamp: iso.slice(0, 8) };
}

/**
 * Generate an AWS SigV4 presigned PUT URL with exact Content-Length signed.
 */
export async function presignS3Put(env, bucket, key, contentLength, expiresSec = 3600) {
  const endpoint = new URL(String(env.S3_ENDPOINT_URL || "").trim());
  const region = String(env.S3_REGION || "").trim() || "auto";
  const { amzDate, dateStamp } = isoTimestamps();
  const credentialScope = `${dateStamp}/${region}/s3/aws4_request`;
  const canonicalUri = `/${bucket}/${encodeS3Path(key)}`;

  const queryParams = [
    ["X-Amz-Algorithm", "AWS4-HMAC-SHA256"],
    ["X-Amz-Credential", `${String(env.S3_ACCESS_KEY_ID || "").trim()}/${credentialScope}`],
    ["X-Amz-Date", amzDate],
    ["X-Amz-Expires", String(expiresSec)],
    ["X-Amz-SignedHeaders", "content-length;host"],
  ];
  const canonicalQuery = queryParams
    .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`)
    .join("&");

  const canonicalHeaders = `content-length:${contentLength}\nhost:${endpoint.host}\n`;
  const canonicalRequest = [
    "PUT",
    canonicalUri,
    canonicalQuery,
    canonicalHeaders,
    "content-length;host",
    "UNSIGNED-PAYLOAD",
  ].join("\n");

  const stringToSign = [
    "AWS4-HMAC-SHA256",
    amzDate,
    credentialScope,
    await sha256Hex(canonicalRequest),
  ].join("\n");

  const signingKey = await getSigningKey(String(env.S3_SECRET_ACCESS_KEY || "").trim(), dateStamp, region, "s3");
  const signature = toHex(await hmacRaw(signingKey, stringToSign));

  return `${endpoint.origin}${canonicalUri}?${canonicalQuery}&X-Amz-Signature=${signature}`;
}

/**
 * Perform a SigV4-authenticated S3 GET or PUT from inside the Worker.
 */
export async function s3Request(env, method, bucket, key, body = null, contentType = "application/json", rangeHeader = "") {
  const endpoint = new URL(String(env.S3_ENDPOINT_URL || "").trim());
  const region = String(env.S3_REGION || "").trim() || "auto";
  const { amzDate, dateStamp } = isoTimestamps();
  const credentialScope = `${dateStamp}/${region}/s3/aws4_request`;
  const canonicalUri = `/${bucket}/${encodeS3Path(key)}`;

  const payloadBytes = body === null ? new Uint8Array(0) : typeof body === "string" ? enc.encode(body) : body;
  const payloadHash = await sha256Hex(payloadBytes);

  const headers = {
    host: endpoint.host,
    "x-amz-content-sha256": payloadHash,
    "x-amz-date": amzDate,
  };
  if (method === "PUT") {
    headers["content-type"] = contentType;
  }
  if (method === "GET" && rangeHeader) {
    headers["range"] = rangeHeader;
  }

  const sortedKeys = Object.keys(headers).sort();
  const canonicalHeaders = sortedKeys.map((k) => `${k}:${headers[k]}\n`).join("");
  const signedHeaders = sortedKeys.join(";");
  const canonicalRequest = [method, canonicalUri, "", canonicalHeaders, signedHeaders, payloadHash].join("\n");
  const stringToSign = ["AWS4-HMAC-SHA256", amzDate, credentialScope, await sha256Hex(canonicalRequest)].join("\n");

  const signingKey = await getSigningKey(String(env.S3_SECRET_ACCESS_KEY || "").trim(), dateStamp, region, "s3");
  const signature = toHex(await hmacRaw(signingKey, stringToSign));
  const authHeader = `AWS4-HMAC-SHA256 Credential=${String(env.S3_ACCESS_KEY_ID || "").trim()}/${credentialScope}, SignedHeaders=${signedHeaders}, Signature=${signature}`;

  const fetchHeaders = {
    "x-amz-content-sha256": payloadHash,
    "x-amz-date": amzDate,
    Authorization: authHeader,
  };
  if (method === "PUT") {
    fetchHeaders["content-type"] = contentType;
  }
  if (method === "GET" && rangeHeader) {
    fetchHeaders["range"] = rangeHeader;
  }

  return fetch(`${endpoint.origin}${canonicalUri}`, {
    method,
    headers: fetchHeaders,
    body: method === "PUT" ? payloadBytes : undefined,
  });
}
