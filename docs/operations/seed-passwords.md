# Seed account passwords

QA and stage each have fixed test accounts (`qa-admin`, `qa-viewer`, …) that E2E suites sign in to. All
accounts of one environment share one password, kept as a repository secret:

| Secret | Environment | Repos with a copy |
|---|---|---|
| `STAGE_SEED_PASSWORD` | stage (`@e2e.alummahnow.net`) | AlUmmahNow, AlUmmahNowCMS, AlUmmahNowUI |
| `QA_SEED_PASSWORD` | QA (`@delivered.resend.dev`) | AlUmmahNow, AlUmmahNowCMS, AlUmmahNowUI, AlUmmahNowApple, AlUmmahNowAndroid |

Every copy must hold the same value. Production has no seed accounts.

## The check

`scripts/release/check-seed-password.ts --env qa|stage` signs in one account with the repo's own secret
(`SEED_PASSWORD`) over HTTP and takes about two seconds. The same file is in AlUmmahNow, AlUmmahNowCMS
(`scripts/release/`) and AlUmmahNowUI (`apps/www/scripts/release/`); change it in all three.

- Releases run it in their first job, before anything is built or deployed.
- The by-hand QA E2E runs do it before installing browsers.
- The seed workflow runs it with `--warn-only`: right after a rotation the old password is still on the
  accounts, and the seed is what replaces it.

`… does not match the stage seed accounts` means this repo's copy differs from what the accounts have.
`Could not check …` means the auth server did not answer; the password may be fine.

## Rotating

1. Make the new value in a file only you can read, never on a command line:

   ```bash
   umask 077 && F=$(mktemp) && openssl rand -base64 30 | tr -d '\n' > "$F"
   ```

2. Set it in every repo in the table, from that file (stage shown; for QA use the QA name and all five repos):

   ```bash
   for r in AlUmmahNow AlUmmahNowCMS AlUmmahNowUI; do
     gh secret set STAGE_SEED_PASSWORD -R "Al-Ummah-Now/$r" < "$F"
   done
   ```

3. Put it on the accounts.
   - **Stage:** run the *Seed QA / stage* workflow with target `stage`. It resets each seed account through
     auth's forgot-password flow, reading the codes from the E2E code sink.
   - **QA:** the seed cannot reset these accounts (their mail does not go to the code sink). Reset each one
     on the QA sign-in page with *Forgot password*, reading the code in Resend, then run the workflow with
     target `qa`.

   Do this while no release is running: until it finishes, every repo's check fails.
4. Update any local copy kept outside the repos, then delete the file: `rm "$F"`.
5. Run each repo's release workflow by hand on `main` (stage only), or wait for the next release: its first
   job says whether that copy signs in.
