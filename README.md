# listen

A lightweight music player for a Google Drive folder of MP3s. It runs entirely in your browser:
it signs in with your Google account, plays straight from Drive, and needs no server or computer
left awake.

`prototype.html` is a throwaway feasibility check. The real player will replace it.

## Run your own copy

The player signs in through a Google Cloud "client" that you own, so your music is only ever
read by you. Setting one up takes about 10 minutes.

1. Fork this repository and turn on GitHub Pages for it (Settings → Pages → deploy from the
   `main` branch, root folder). Your site will be at `https://<your-username>.github.io/<repo>/`.
2. Go to [console.cloud.google.com](https://console.cloud.google.com) and create a project,
   for example "Listen".
3. In **APIs & Services → Library**, enable the **Google Drive API**.
4. Open **Google Auth Platform** and choose **Get started**. Give the app a name, choose
   **External** as the audience, and enter your email where asked.
5. In **Audience → Test users**, add the Google account that holds your music. Leave the app in
   **Testing**: then only the test users you list can sign in.
6. In **Data Access → Add or remove scopes**, add:
   - `https://www.googleapis.com/auth/drive.readonly`, to read your music folder
   - `https://www.googleapis.com/auth/drive.file`, to save favorites and play counts to a file
     the player creates itself
7. In **Clients → Create client**, choose **Web application**. Under **Authorized JavaScript
   origins**, add `https://<your-username>.github.io` (exactly that: no path, no trailing slash).
   You need no redirect URIs.
8. Copy the **Client ID** (it ends in `.apps.googleusercontent.com`) into `config.js` and push.

The first time you sign in, Google warns that it hasn't verified the app. That's expected for an
app in Testing that only you use: choose **Continue**.

### Is it safe to commit the client ID?

Yes. A web client ID is public by design: every site that uses Google sign-in includes one in
its page. Google only accepts sign-ins from the origins you registered in step 7, and only from
the test users you added in step 5. There is no client secret anywhere in this setup.
