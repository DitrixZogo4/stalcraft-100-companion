#!/bin/sh
set -eu

: "${MINIO_ROOT_USER:?MINIO_ROOT_USER is required}"
: "${MINIO_ROOT_PASSWORD:?MINIO_ROOT_PASSWORD is required}"
: "${S3_BUCKET:?S3_BUCKET is required}"
S3_ENDPOINT="${S3_ENDPOINT:-http://minio:9000}"
S3_REGION="${S3_REGION:-us-east-1}"

case "$S3_ENDPOINT" in
  http://*|https://*) ;;
  *)
    echo "S3_ENDPOINT must use http:// or https://." >&2
    exit 1
    ;;
esac
case "$S3_REGION" in
  *[!a-z0-9-]*|"")
    echo "S3_REGION contains unsupported characters." >&2
    exit 1
    ;;
esac
if ! printf '%s\n' "$S3_BUCKET" | grep -Eq '^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$'; then
  echo "S3_BUCKET is not a valid bucket name." >&2
  exit 1
fi

S3_ENDPOINT="${S3_ENDPOINT%/}"
BUCKET_URL="$S3_ENDPOINT/$S3_BUCKET"
SIGV4="aws:amz:$S3_REGION:s3"

head_bucket() {
  curl -sS --aws-sigv4 "$SIGV4" \
    --user "$MINIO_ROOT_USER:$MINIO_ROOT_PASSWORD" \
    -I -o /dev/null -w '%{http_code}' "$BUCKET_URL"
}

status="$(head_bucket)"
case "$status" in
  200)
    echo "MinIO bucket '$S3_BUCKET' already exists."
    exit 0
    ;;
  404)
    ;;
  *)
    echo "MinIO bucket check failed with HTTP $status." >&2
    exit 1
    ;;
esac

create_status="$(curl -sS --aws-sigv4 "$SIGV4" \
  --user "$MINIO_ROOT_USER:$MINIO_ROOT_PASSWORD" \
  -X PUT --data-binary '' -o /dev/null -w '%{http_code}' "$BUCKET_URL")"
if [ "$create_status" = "200" ]; then
  echo "Created MinIO bucket '$S3_BUCKET'."
  exit 0
fi

# A concurrent external initializer may have created the bucket after HEAD.
# Accept only if the authenticated follow-up check confirms it is usable.
status="$(head_bucket)"
if [ "$status" = "200" ]; then
  echo "MinIO bucket '$S3_BUCKET' became available during initialization."
  exit 0
fi

echo "MinIO bucket creation failed with HTTP $create_status; follow-up HEAD returned $status." >&2
exit 1
