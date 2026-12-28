# AWS Lambda test

This test runs our own Chromium in an AWS Lambda function.
Each agent step is one short invocation, and the browser session waits in S3 between steps.
The test measures what a local run cannot: the real cold start, how often a step finds its browser still in memory, and the real S3 delay.
It is separate from the Onyx server, and it adds no route to it.

## Run it

1. Sign in to the AWS account that the test should use and open [CloudShell in N. Virginia](https://us-east-1.console.aws.amazon.com/cloudshell/home?region=us-east-1).
   CloudShell uses your console login, so you need no access key.
2. Paste this line.

   ```
   cd /tmp && rm -rf onyx-browser && git clone -q --depth 1 https://github.com/seahsky/onyx-browser && bash onyx-browser/aws-test/run.sh
   ```

3. Check the account number on the screen, then type `yes`.
4. Wait about 35 minutes, and press Enter every 10 minutes.
   CloudShell closes when no key is pressed for 20 to 30 minutes.
   If it closes, open it again and paste the same line. The script continues after the last finished test.
5. Copy the lines between `===== results` and `===== end =====`.

The script makes a CloudFormation stack named `onyx` and a Lambda function named `onyx-browser`.
If they exist already from an earlier run, the script updates them.
The account can hold other projects: the script stops before any change if one of them already uses these two names.
Only callers with rights in your account can invoke the function, because it has no public address.
One full run costs about $0.01 by estimate if other projects already use the account's free Lambda allowance, and less if not.

## Delete it

This line deletes the function, the stored sessions, the images and the stack.

```
cd /tmp && rm -rf onyx-browser && git clone -q --depth 1 https://github.com/seahsky/onyx-browser && bash onyx-browser/aws-test/run.sh clean
```

## If CloudShell does not open

AWS can take up to two days to verify a new account, and CloudShell stays closed until then.
A Mac can run the same script with [AWS CLI](https://docs.aws.amazon.com/cli/latest/userguide/getting-started-install.html) 2.32.0 or later.
Nobody has tested the script on a Mac yet.

```
aws login --profile onyx --region us-east-1
AWS_PROFILE=onyx bash aws-test/run.sh
```

The separate profile keeps this login away from your other AWS accounts.
Check the account number before you type `yes`, because access keys in the shell's environment win over the profile.

## Run it without an account

`bash local.sh check` builds the image and runs the state and safety test under AWS's Lambda emulator.
It needs Linux x86_64, Docker, curl and Python 3.

## Files

- `run.sh`: setup, deploy, tests and clean-up in AWS. `bootstrap.yaml`: the CloudFormation stack.
- `build.sh`: builds and pushes the image with crane, without Docker. `tools.sh`: downloads the pinned Node and crane.
- `measure.ts`: the tests. `local.sh`: the local run. `results-local.txt`: what the local run showed.
- `src/handler.ts`: one step. `src/session.ts`: the snapshot and the S3 calls. `src/runtime.ts`: the Lambda runtime loop.
- `src/shop.ts`: a test shop inside the function. It starts only when `TEST_SHOP` is set.
