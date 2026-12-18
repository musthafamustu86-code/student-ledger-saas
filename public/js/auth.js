// Authentication + the admin check.
// Anyone can *try* to sign in, but the data is only readable if /admins/{uid} exists
// (enforced again, server-side, by firestore.rules).
import {
  auth,
  db,
  doc,
  getDoc,
  setDoc,
  serverTimestamp,
  onAuthStateChanged,
  signInWithEmailAndPassword,
  signOut,
  sendPasswordResetEmail,
} from "./firebase.js";
import { state } from "./state.js";

const ZERO_SUMMARY = () => ({
  totalStudents: 0,
  archivedStudents: 0,
  totalDeposits: 0,
  totalWithdrawals: 0,
  netBalance: 0,
  txCount: 0,
  depositsByDay: {},
  updatedAt: serverTimestamp(),
});

/** Create meta/summary on first run (the rules only allow creating it with zeros). */
async function ensureSummary() {
  const ref = doc(db, "meta", "summary");
  const snap = await getDoc(ref);
  if (!snap.exists()) await setDoc(ref, ZERO_SUMMARY());
}

export function watchAuth({ onReady, onSignedOut, onDenied, onError }) {
  onAuthStateChanged(auth, async (user) => {
    if (!user) {
      state.user = null;
      onSignedOut();
      return;
    }
    try {
      const snap = await getDoc(doc(db, "admins", user.uid));
      if (!snap.exists()) {
        state.user = null;
        onDenied(user);
        return;
      }
      state.user = { uid: user.uid, email: user.email, name: snap.data().name || user.email };
      await ensureSummary();
      onReady(state.user);
    } catch (e) {
      onError(e);
    }
  });
}

export function login(email, password) {
  return signInWithEmailAndPassword(auth, email.trim(), password);
}

export function logout() {
  return signOut(auth);
}

export function resetPassword(email) {
  return sendPasswordResetEmail(auth, email.trim());
}

export function loginErrorMessage(e) {
  switch (e?.code) {
    case "auth/invalid-credential":
    case "auth/wrong-password":
    case "auth/user-not-found":
    case "auth/invalid-email":
      return "Incorrect email or password.";
    case "auth/too-many-requests":
      return "Too many attempts. Wait a few minutes or reset your password.";
    case "auth/user-disabled":
      return "This account has been disabled.";
    case "auth/network-request-failed":
      return "Network problem. Check your connection and try again.";
    case "auth/operation-not-allowed":
      return "Email/Password sign-in is not enabled in Firebase Authentication yet.";
    default:
      return e?.message || "Could not sign in. Please try again.";
  }
}
