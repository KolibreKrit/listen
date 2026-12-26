# Setup (Run your own copy)

Listen signs in through a Google Cloud OAuth client that you own, so your music is only ever read by you. Setting one up takes about 10 minutes.

## 1. Host the site

Fork this repository and enable **GitHub Pages** for your fork:

- Go to **Settings → Pages** and deploy from the `main` branch, root folder.
- Your site will be available at `https://<your-username>.github.io/<repo>/`.

## 2. Create a Google Cloud OAuth client

1. Go to [console.cloud.google.com](https://console.cloud.google.com) and create a project (for example, `Listen`).
2. In **APIs & Services → Library**, enable the **Google Drive API**.
3. Open **Google Auth Platform** and choose **Get started**. Give the app a name, choose **External** as the audience, and enter your email where asked.
4. In **Audience → Test users**, add the Google account that holds your music. Leave the app in **Testing** so only the test users you list can sign in.
5. In **Data Access → Add or remove scopes**, add:
   - `https://www.googleapis.com/auth/drive.readonly` — to read your music folders
   - `https://www.googleapis.com/auth/drive.file` — to save favorites, play counts, and logs in the folder Listen creates
6. In **Clients → Create client**, choose **Web application**.
   - Under **Authorized JavaScript origins**, add `https://<your-username>.github.io` (origin only: no path, no trailing slash).
   - No redirect URIs are needed.

## 3. Configure `config.js`

Copy the **Client ID** (ending in `.apps.googleusercontent.com`) into `config.js`:

```js
window.LISTEN_CONFIG = {
  clientId: 'YOUR_CLIENT_ID.apps.googleusercontent.com',
  folders: ['Music'],          // optional: default Drive folder names, links, or IDs
  appFolder: 'Listen app data', // optional: private Drive folder for app data
};
```

- `folders` sets the initial playlists to load. Leave it out to be prompted to pick folders after signing in. If you configure `folders`, keep the first folder first—favorites and play counts identify songs directly inside that first folder by file name alone.
- Push your changes to `main`.

> **Updating `config.js` later:** Also increment the number in `js/version.js`. Devices that have already opened the page keep their cached copy until that version number increases.

## First sign-in

The first time you sign in, Google displays a warning that the app hasn't been verified. This is expected for a personal app kept in **Testing** mode—choose **Continue**.

## Is it safe to commit the client ID?

Yes. A web OAuth client ID is public by design: every site using Google sign-in includes one in its client-side code. Google only accepts sign-ins from the Authorized JavaScript origins you registered and only from the test users you listed. There is no client secret in this setup.
