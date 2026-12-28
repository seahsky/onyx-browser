#!/usr/bin/env bash
# Sets up, deploys and measures the browser test in your AWS account. Run it again after a stop: it skips the finished parts.
# bash run.sh          everything, about 35 minutes
# bash run.sh clean    delete everything that it made in AWS
set -euo pipefail
cd "$(dirname "$0")"
export AWS_REGION=us-east-1 AWS_PAGER=""
WHO=$(aws sts get-caller-identity --query '[Account,Arn]' --output text)
ACCOUNT=${WHO%%[[:space:]]*}
printf '\nAWS account:  %s\nSigned in as: %s\nRegion:       %s\n\n' "$ACCOUNT" "${WHO##*[[:space:]]}" "$AWS_REGION"
echo "This touches only the stack onyx, the function onyx-browser, and what that stack holds. Other projects in the account stay as they are."
read -rp "Is this the AWS account that the test should use? Type yes to continue: " ANSWER
[ "$ANSWER" = yes ] || { echo "Stopped. Nothing changed."; exit 1; }

export FUNCTION=onyx-browser BUCKET=onyx-sessions-$ACCOUNT
RESULTS=$HOME/onyx-results
or_missing() {
  local out
  out=$("$@" 2>&1) || [[ $out =~ NotFound|NoSuch|"does not exist" ]] || { echo "$out" >&2; return 1; }
  echo "$out"
}
stack_failed() {
  aws cloudformation describe-stack-events --stack-name onyx --query "StackEvents[?contains(ResourceStatus,'FAILED')].[LogicalResourceId,ResourceStatusReason]" --output text
  echo "CloudFormation failed. Copy the lines above into the project chat."; exit 1
}
delete_stack() { aws cloudformation delete-stack --stack-name onyx; aws cloudformation wait stack-delete-complete --stack-name onyx || stack_failed; }

# The account can hold other projects, and AWS overwrites a stack or a function that has the same name.
STACK=$(or_missing aws cloudformation describe-stacks --stack-name onyx --query 'Stacks[0].[StackStatus,Description]' --output text)
[[ $STACK == *"does not exist"* || $STACK == *"Onyx browser test."* ]] || { echo "This account has a stack named onyx that is not from this test. Stopped. Nothing changed."; exit 1; }
ROLE=$(or_missing aws lambda get-function-configuration --function-name $FUNCTION --query Role --output text)
[[ $ROLE == *ResourceNotFound* || $ROLE == "arn:aws:iam::$ACCOUNT:role/onyx-browser" ]] || { echo "This account has a function named $FUNCTION that is not from this test. Stopped. Nothing changed."; exit 1; }

# The first version of this stack had a deploy user. CloudFormation cannot delete a user that still has an access key.
DEPLOYER=$(or_missing aws cloudformation describe-stack-resource --stack-name onyx --logical-resource-id Deployer --query StackResourceDetail.PhysicalResourceId --output text)
if [ "$DEPLOYER" = onyx-deployer ]; then
  KEYS=$(or_missing aws iam list-access-keys --user-name onyx-deployer --query 'AccessKeyMetadata[].AccessKeyId' --output text)
  if [[ $KEYS != *NoSuchEntity* ]]; then
    for KEY in $KEYS; do aws iam delete-access-key --user-name onyx-deployer --access-key-id "$KEY"; echo "Deleted the access key $KEY of onyx-deployer. The test does not use it."; done
  fi
fi

if [ "${1:-}" = clean ]; then
  or_missing aws lambda delete-function --function-name $FUNCTION >/dev/null
  if [[ $STACK != *"does not exist"* ]]; then
    or_missing aws s3 rm "s3://$BUCKET" --recursive --only-show-errors >/dev/null
    delete_stack
  fi
  echo "Deleted the function, the sessions, the images and the stack. The results are still in $RESULTS."; exit
fi

echo "1 of 3: storage, image store and role"
# CloudFormation cannot update a stack whose creation failed. Such a stack holds nothing.
[[ $STACK != ROLLBACK_COMPLETE* ]] || delete_stack
aws cloudformation deploy --stack-name onyx --template-file bootstrap.yaml --capabilities CAPABILITY_NAMED_IAM --no-fail-on-empty-changeset || stack_failed

echo "2 of 3: the browser image and the function"
source tools.sh
[ -d node_modules ] || npm ci --no-audit --no-fund --loglevel=error
TAG=$(cat tools.sh build.sh package-lock.json measure.ts src/*.ts | git hash-object --stdin | cut -c1-12)
REGISTRY=$ACCOUNT.dkr.ecr.$AWS_REGION.amazonaws.com; IMAGE=$REGISTRY/onyx-browser:$TAG
FOUND=$(or_missing aws ecr describe-images --repository-name onyx-browser --image-ids "imageTag=$TAG" --query 'imageDetails[0].imageSizeInBytes' --output text)
if [[ $FOUND == *NotFound* ]]; then
  export DOCKER_CONFIG=$TOOLS/login
  aws ecr get-login-password | crane auth login "$REGISTRY" --username AWS --password-stdin
  bash build.sh "$IMAGE"
fi
FOUND=$(or_missing aws lambda get-function-configuration --function-name $FUNCTION --query State --output text)
if [[ $FOUND == *ResourceNotFound* ]]; then
  aws lambda create-function --function-name $FUNCTION --package-type Image --code "ImageUri=$IMAGE" --role "arn:aws:iam::$ACCOUNT:role/onyx-browser" \
    --architectures x86_64 --memory-size 2048 --timeout 30 --environment "Variables={BUCKET=$BUCKET,TEST_SHOP=1}" --query State --output text
  aws lambda wait function-active-v2 --function-name $FUNCTION
else
  aws lambda update-function-code --function-name $FUNCTION --image-uri "$IMAGE" --query LastUpdateStatus --output text
  aws lambda wait function-updated-v2 --function-name $FUNCTION
fi

echo "3 of 3: five tests, about 30 minutes. Press Enter from time to time, because CloudShell closes when no key is pressed for 20 minutes."
mkdir -p "$RESULTS"
measure() {
  local name=$1 minutes=$2 file="$RESULTS/$TAG-$1.txt"; shift 2
  [ ! -f "$file" ] || { echo "-- $name: finished earlier"; return; }
  echo "-- $name: about $minutes min"
  # A result gets its final name only when the test is complete, so the next run repeats a stopped test.
  if node measure.ts "$@" 2>&1 | tee "$file.part"; then mv "$file.part" "$file"; return; fi
  echo "The function's log:"; aws logs tail /aws/lambda/$FUNCTION --since 5m --format short | tail -40
  echo "This test failed. Copy everything from \"-- $name\" to here into the project chat."; exit 1
}
measure 1-state 2 state
measure 2-cold 5 cold 10 https://nodejs.org/en
measure 3-one-session 4 reuse 1 20 10
measure 4-three-sessions 4 reuse 3 20 10
measure 5-long-gaps 16 reuse 1 3 300
printf '\nAll tests are complete. Copy the lines between the marks into the project chat.\n\n===== results %s =====\n' "$TAG"
cat "$RESULTS/$TAG"-*.txt
echo "===== end ====="
