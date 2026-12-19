# QA test mailbox (uat only)

The real mailbox, saige@tr-trainingsolutions.com, belongs to prod. QA uses its own free Gmail account so no real mail or contacts reach the QA database.

Nothing here touches prod. Do not set these secrets on the prod Worker.

## One-time setup

1. Make a free Gmail account just for testing (for example, a name with "qa" in it).
2. Open Google Cloud Console and make a project (or use an existing one).
3. Go to APIs and services, then Library. Turn on the **Gmail API**.
4. Go to OAuth consent screen. Choose **External**. Leave it in **Testing**. Add your test Gmail under **Test users**.
5. Go to Credentials. Choose Create credentials, then **OAuth client ID**. Pick **Web application**. Under Authorized redirect URIs add `https://developers.google.com/oauthplayground`. Save, and keep the client ID and client secret in your own notes.
6. Open the Google OAuth Playground (developers.google.com/oauthplayground). Click the gear. Tick **Use your own OAuth credentials** and enter your client ID and secret.
7. In Step 1, type these two scopes and Authorize:
   - `https://www.googleapis.com/auth/gmail.modify`
   - `https://www.googleapis.com/auth/gmail.send`
   Sign in with the test Gmail. If Google warns the app is not verified, continue (it is yours).
8. In Step 2, click **Exchange authorization code for tokens**. Copy the **refresh token**.
9. In Cloudflare, open the Worker **trts-hub-service-uat**, then Settings, then Variables and secrets. Add three **secrets**:
   - `GMAIL_OAUTH_CLIENT_ID`
   - `GMAIL_OAUTH_CLIENT_SECRET`
   - `GMAIL_OAUTH_REFRESH_TOKEN`
10. Open the uat hub, go to Email. It should say Connected to your test Gmail. The 5-minute sync then copies that test mailbox into the uat database.

## Every 7 days

While the Google app is in Testing mode, the refresh token stops working after 7 days. When Email says Not connected or the sync flags an error:

1. Repeat steps 6 to 8 to get a new refresh token.
2. Replace only `GMAIL_OAUTH_REFRESH_TOKEN` in Cloudflare.

## How it works

If the Worker has the Workspace connection (prod), that is used. If not, and all three secrets are set, the hub trades the refresh token for a short access token and uses it for Gmail calls. With neither, Email shows Not connected.
