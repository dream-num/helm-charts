#!/bin/bash
set -euo pipefail

chartsFolder=${1:-./../../../charts}
RELEASE_VERSION=${2:-}

ls $chartsFolder

YQ=mikefarah/yq:4
# YQ=univer-acr-registry.cn-shenzhen.cr.aliyuncs.com/release/yq:4

UNIVERSER_VERSION=$(cat $chartsFolder/universer/values.yaml | docker run --rm -i $YQ e '.image.tag' -)
UNIVERSER_SQL_VERSION=$(cat $chartsFolder/universer/values.yaml | docker run --rm -i $YQ e '.job.image.tag' -)
UNIVER_COLLABORATION_VERSION=$(cat $chartsFolder/collaboration-server/values.yaml | docker run --rm -i $YQ e '.image.tag' -)
UNIVER_COLLABORATION_LITE_VERSION=$(cat $chartsFolder/collaboration-demo/values.yaml | docker run --rm -i $YQ e '.image.tag' -)
UNIVER_WORKER_EXCHANGE_VERSION=$(cat $chartsFolder/univer-stack/values.yaml | docker run --rm -i $YQ e '.worker.image.tag' -)

RELEASE_VERSION="${RELEASE_VERSION:-${UNIVERSER_VERSION}}"
echo "UNIVERSER_VERSION: $UNIVERSER_VERSION"
echo "RELEASE_VERSION: $RELEASE_VERSION"

sed -i -e 's/${UNIVERSER_VERSION}/'${UNIVERSER_VERSION}'/g' image-list.sh
sed -i 's/${UNIVERSER_SQL_VERSION}/'${UNIVERSER_SQL_VERSION}'/g' image-list.sh
sed -i 's/${UNIVER_COLLABORATION_VERSION}/'${UNIVER_COLLABORATION_VERSION}'/g' image-list.sh
sed -i 's/${UNIVER_COLLABORATION_LITE_VERSION}/'${UNIVER_COLLABORATION_LITE_VERSION}'/g' image-list.sh
sed -i 's/${UNIVER_WORKER_EXCHANGE_VERSION}/'${UNIVER_WORKER_EXCHANGE_VERSION}'/g' image-list.sh

cat image-list.sh

. ./image-list.sh

pull_with_retry() {
    local image=$1
    local max_retries=5
    local retry_delay=10
    local attempt=1

    while [[ $attempt -le $max_retries ]]; do
        echo "Pulling $image (attempt $attempt/$max_retries)..."
        if docker pull "$image"; then
            return 0
        fi

        if [[ $attempt -lt $max_retries ]]; then
            echo "Failed to pull $image, retrying in ${retry_delay}s..."
            sleep $retry_delay
        fi

        attempt=$((attempt + 1))
    done

    echo "Failed to pull image after $max_retries attempts: $image"
    return 1
}

# pull univer service images
for image in "${images[@]}"; do
    pull_with_retry "$image" || exit 1
done

# pull observability images
for image in "${observability_images[@]}"; do
    pull_with_retry "$image" || exit 1
done

docker save "${images[@]}" | gzip > univer-image.tar.gz

docker save "${observability_images[@]}" | gzip > observability-image.tar.gz

helm_pull_with_retry() {
    local ref=$1
    shift
    local max_retries=12
    local retry_delay=15
    local attempt=1

    while [[ $attempt -le $max_retries ]]; do
        echo "Pulling helm chart $ref (attempt $attempt/$max_retries)..."
        if helm pull "$ref" "$@"; then
            return 0
        fi

        if [[ $attempt -lt $max_retries ]]; then
            echo "Failed to pull $ref, retrying in ${retry_delay}s..."
            sleep $retry_delay
        fi

        attempt=$((attempt + 1))
    done

    echo "ERROR: Failed to pull helm chart after $max_retries attempts: $ref" >&2
    return 1
}

helm_pull_with_retry oci://univer-acr-registry.cn-shenzhen.cr.aliyuncs.com/helm-charts/univer-stack --version "${RELEASE_VERSION}" --destination .

helm_pull_with_retry oci://univer-acr-registry.cn-shenzhen.cr.aliyuncs.com/helm-charts/univer-observability --destination .

chart=$(ls univer-stack-*.tgz | head -n 1)
if [[ -z "$chart" || ! -f "$chart" ]]; then
    echo "ERROR: univer-stack chart archive not found" >&2
    exit 1
fi

tar -cvf "k8s-all-in-one.${RELEASE_VERSION}.tar" \
    univer-image.tar.gz \
    "$chart" \
    univer-observability-*.tgz \
    image-list.sh load-image.sh

tar_entries=$(tar -tf "k8s-all-in-one.${RELEASE_VERSION}.tar")
for req in "univer-image.tar.gz" "univer-stack-" "univer-observability-" "load-image.sh"; do
    if ! grep -q "$req" <<<"$tar_entries"; then
        echo "ERROR: k8s-all-in-one.${RELEASE_VERSION}.tar missing required entry matching: $req" >&2
        exit 1
    fi
done

echo "ALLINONE_PATH=$(echo $PWD/k8s-all-in-one.${RELEASE_VERSION}.tar)" >> $GITHUB_ENV
echo "ALLINONE_TAR=$(echo k8s-all-in-one.${RELEASE_VERSION}.tar)" >> $GITHUB_ENV