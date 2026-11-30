// ✅ NEW FILE — Google Drive upload for the Supplier Invoice Portal.
// Auth: OAuth2 refresh token (personal/any Google account) if GOOGLE_OAUTH_* are set,
// otherwise a service account (GOOGLE_SERVICE_ACCOUNT_JSON). Nothing is hardcoded.
const fs = require('fs');
const { google } = require('googleapis');

let drive;
const getDrive = () => {
  if (drive) return drive;
  let auth;
  if (process.env.GOOGLE_OAUTH_CLIENT_ID && process.env.GOOGLE_OAUTH_CLIENT_SECRET && process.env.GOOGLE_OAUTH_REFRESH_TOKEN) {
    auth = new google.auth.OAuth2(process.env.GOOGLE_OAUTH_CLIENT_ID, process.env.GOOGLE_OAUTH_CLIENT_SECRET);
    auth.setCredentials({ refresh_token: process.env.GOOGLE_OAUTH_REFRESH_TOKEN });
  } else {
    auth = new google.auth.GoogleAuth({
      credentials: JSON.parse(process.env.GOOGLE_SERVICE_ACCOUNT_JSON),
      scopes: ['https://www.googleapis.com/auth/drive'],
    });
  }
  drive = google.drive({ version: 'v3', auth });
  return drive;
};

// Drive upload is active only when a target folder is configured
const driveEnabled = () => !!process.env.GOOGLE_DRIVE_FOLDER_ID;

const uploadToDrive = async ({ filePath, name, mimeType }) => {
  const r = await getDrive().files.create({
    requestBody: { name, parents: [process.env.GOOGLE_DRIVE_FOLDER_ID] },
    media: { mimeType, body: fs.createReadStream(filePath) },
    fields: 'id, name, webViewLink',
    supportsAllDrives: true, // required for Shared Drives
  });
  return r.data;
};

module.exports = { driveEnabled, uploadToDrive };
