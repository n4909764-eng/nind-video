// Module-level store so an edit request survives unmounting VideoPage
// while the user is sent to the main creations grid immediately.
import axios from "axios";
import { apiErrorMessage } from "./apiMessages";

const BACKEND_URL = process.env.REACT_APP_BACKEND_URL;
const API = `${BACKEND_URL}/api`;

let current = null;
const listeners = new Set();

function emit() {
  listeners.forEach((fn) => {
    try { fn(current); } catch (_) {}
  });
}

export function getPendingEdit() {
  return current;
}

export function subscribePendingEdit(fn) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

export function clearPendingEdit(tempId) {
  if (current && (!tempId || current.tempId === tempId)) {
    current = null;
    emit();
  }
}

/**
 * Start the modify request and return at once. Callers should navigate
 * to the main screen without awaiting the promise.
 */
export function startPendingEdit({ fromId, prompt, language, attachments, title, poster_url }) {
  const tempId = `pending_edit_${Date.now()}`;
  current = {
    tempId,
    fromId,
    title: title || "",
    poster_url: poster_url || "",
    status: "requesting",
    progress: 5,
    modified_from: fromId,
    prompt,
  };
  emit();
  const promise = axios
    .post(`${API}/video/${fromId}/modify`, {
      prompt,
      language,
      attachments: (attachments || []).map((a) => ({
        uploadedUrl: a.uploadedUrl,
        type: a.type,
      })),
    })
    .then((res) => {
      if (!current || current.tempId !== tempId) return current;
      current = {
        ...current,
        status: "accepted",
        realId: res.data && res.data.id,
        project: res.data,
      };
      emit();
      return current;
    })
    .catch((err) => {
      if (current && current.tempId === tempId) {
        current = {
          ...current,
          status: "request_failed",
          error: apiErrorMessage(err, "editFailed"),
        };
        emit();
      }
      throw err;
    });
  return { tempId, promise };
}
