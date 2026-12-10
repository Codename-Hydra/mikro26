import fs from "fs";
import { cert, getApps, initializeApp, type ServiceAccount } from "firebase-admin/app";
import { getAuth, type DecodedIdToken } from "firebase-admin/auth";
import { getAllowedInstitutionDomain } from "./config";

function toServiceAccount(raw: {
  project_id: string;
  client_email: string;
  private_key: string;
}): ServiceAccount {
  return {
    projectId: raw.project_id,
    clientEmail: raw.client_email,
    privateKey: raw.private_key.replace(/\\n/g, "\n"),
  };
}

function loadServiceAccount(): ServiceAccount {
  const saPath = process.env.FIREBASE_SERVICE_ACCOUNT_PATH;
  if (saPath) {
    const parsed = JSON.parse(fs.readFileSync(saPath, "utf8")) as {
      project_id: string;
      client_email: string;
      private_key: string;
    };
    return toServiceAccount(parsed);
  }

  const rawB64 = process.env.FIREBASE_SERVICE_ACCOUNT_B64;
  if (rawB64) {
    const parsed = JSON.parse(Buffer.from(rawB64, "base64").toString("utf8")) as {
      project_id: string;
      client_email: string;
      private_key: string;
    };
    return toServiceAccount(parsed);
  }

  const rawJson = process.env.FIREBASE_SERVICE_ACCOUNT_JSON;
  if (rawJson) {
    const parsed = JSON.parse(rawJson) as {
      project_id: string;
      client_email: string;
      private_key: string;
    };
    return toServiceAccount(parsed);
  }

  const projectId = process.env.FIREBASE_PROJECT_ID;
  const clientEmail = process.env.FIREBASE_CLIENT_EMAIL;
  const privateKey = process.env.FIREBASE_PRIVATE_KEY;

  if (!projectId || !clientEmail || !privateKey) {
    throw new Error("Firebase Admin credentials are not configured in environment variables.");
  }

  return {
    projectId,
    clientEmail,
    privateKey: privateKey.replace(/\\n/g, "\n"),
  };
}

function getFirebaseAdminAuth() {
  if (getApps().length === 0) {
    initializeApp({
      credential: cert(loadServiceAccount()),
    });
  }
  return getAuth();
}

export interface VerifiedInstitutionIdentity {
  uid: string;
  email: string;
  domain: string;
  fullName: string;
  photoUrl: string | null;
  decoded: DecodedIdToken;
}

export async function verifyGoogleInstitutionToken(
  idToken: string
): Promise<VerifiedInstitutionIdentity> {
  const auth = getFirebaseAdminAuth();
  const decoded = await auth.verifyIdToken(idToken, true);

  if (!decoded.email || !decoded.email_verified) {
    throw new Error("A verified institutional email address is required.");
  }

  const signInProvider = decoded.firebase?.sign_in_provider;
  if (signInProvider !== "google.com") {
    throw new Error("Authentication must use institutional Google sign-in.");
  }

  const email = decoded.email.trim().toLowerCase();
  const atIndex = email.lastIndexOf("@");
  if (atIndex === -1) {
    throw new Error("Invalid email format returned by provider.");
  }

  const domain = email.slice(atIndex + 1);
  const allowedDomain = getAllowedInstitutionDomain();

  if (domain !== allowedDomain) {
    throw new Error(
      `Only @${allowedDomain} institutional Google accounts are eligible for access.`
    );
  }

  const rawName = typeof decoded.name === "string" ? decoded.name.trim() : "";
  const fallbackName = email.slice(0, atIndex);
  const fullName = rawName.length > 0 ? rawName : fallbackName;
  const photoUrl = typeof decoded.picture === "string" ? decoded.picture : null;

  return {
    uid: decoded.uid,
    email,
    domain,
    fullName,
    photoUrl,
    decoded,
  };
}
