/**
 * Serverless-friendly replacement for Socket.IO (Vercel does not support WebSockets).
 *
 * Exposes the same small API the pages already use (getSocket().emit / on / off / connected),
 * but is backed by REST calls and lightweight polling:
 *
 *  student  join:attempt           -> polls GET /assessment/attempt/:id  => proctor:locked / unlocked / disqualified
 *  student  student:tab_switch     -> POST /assessment/report-malpractice
 *  student  student:camera_help_request -> POST /assessment/camera-help-request
 *  admin    join:admin             -> polls GET /admin/pending-alerts + /admin/camera-requests
 *                                     => admin:malpractice_alert / admin:action_resolved /
 *                                        admin:camera_help_request / admin:camera_exemption_confirmed
 *
 * Admin actions (give chance / reject / camera exemption) are already performed through REST by the
 * dashboard, so those emits are no-ops here. Polling starts when a page registers listeners and stops
 * automatically when the last listener is removed, the attempt is finished, or the user logs out.
 */
import { apiRequest } from "./api";

type Handler = (...args: any[]) => void;

const ATTEMPT_POLL_MS = 5000;
const ADMIN_POLL_MS = 5000;

const LOCK_MESSAGE =
  "Assessment locked due to multiple malpractice violations. Administrator has been notified to review your session.";
const UNLOCK_MESSAGE =
  "The administrator has granted you another chance. Please return to fullscreen and do not leave the exam tab.";
const DISQ_MESSAGE =
  "Your assessment has been disqualified by the administrator due to malpractice violations.";

const PROCTOR_EVENTS = ["proctor:warning", "proctor:locked", "proctor:unlocked", "proctor:disqualified"];
const ADMIN_EVENTS = [
  "admin:malpractice_alert",
  "admin:action_resolved",
  "admin:camera_help_request",
  "admin:camera_exemption_confirmed",
];

class PollingSocket {
  connected = true;

  private handlers = new Map<string, Set<Handler>>();

  // student attempt polling
  private attemptId: string | null = null;
  private attemptTimer: ReturnType<typeof setInterval> | null = null;
  private lastStatus: string | null = null;
  private attemptBusy = false;

  // admin polling
  private adminTimer: ReturnType<typeof setInterval> | null = null;
  private knownAlertIds = new Set<string>();
  private knownCameraIds = new Set<string>();
  private adminBusy = false;

  on(event: string, handler: Handler) {
    if (!this.handlers.has(event)) this.handlers.set(event, new Set());
    this.handlers.get(event)!.add(handler);
    return this;
  }

  off(event: string, handler?: Handler) {
    if (!handler) this.handlers.delete(event);
    else this.handlers.get(event)?.delete(handler);
    this.cleanup();
    return this;
  }

  emit(event: string, data?: any) {
    switch (event) {
      case "join:attempt":
        if (typeof data === "string") this.startAttemptPolling(data);
        break;
      case "join:admin":
        this.startAdminPolling();
        break;
      case "student:tab_switch":
        apiRequest("/assessment/report-malpractice", {
          method: "POST",
          body: JSON.stringify({
            attemptId: data?.attemptId,
            violationType: data?.violationType || "TAB_SWITCH",
          }),
        }).catch((err) => console.error("Report malpractice error:", err));
        break;
      case "student:camera_help_request":
        apiRequest("/assessment/camera-help-request", {
          method: "POST",
          body: JSON.stringify({ reason: data?.reason }),
        }).catch((err) => console.error("Camera help request error:", err));
        break;
      // join:student           -> CameraGuard already refreshes /auth/me every 4s
      // admin:give_chance / admin:reject_student / admin:grant_camera_exemption
      //                        -> dashboard already calls the REST endpoints
      default:
        break;
    }
    return this;
  }

  private fire(event: string, payload?: any) {
    this.handlers.get(event)?.forEach((h) => {
      try {
        h(payload);
      } catch (err) {
        console.error(`Handler error for ${event}:`, err);
      }
    });
  }

  private hasListeners(events: string[]) {
    return events.some((e) => (this.handlers.get(e)?.size ?? 0) > 0);
  }

  private cleanup() {
    if (!this.hasListeners(PROCTOR_EVENTS)) this.stopAttemptPolling();
    if (!this.hasListeners(ADMIN_EVENTS)) this.stopAdminPolling();
  }

  // ---------- student ----------
  private startAttemptPolling(attemptId: string) {
    if (this.attemptId === attemptId && this.attemptTimer) return;
    this.stopAttemptPolling();
    this.attemptId = attemptId;
    this.lastStatus = null;
    this.pollAttempt();
    this.attemptTimer = setInterval(() => this.pollAttempt(), ATTEMPT_POLL_MS);
  }

  private stopAttemptPolling() {
    if (this.attemptTimer) clearInterval(this.attemptTimer);
    this.attemptTimer = null;
    this.attemptId = null;
    this.lastStatus = null;
  }

  private async pollAttempt() {
    if (this.attemptBusy || !this.attemptId) return;
    if (!localStorage.getItem("izeon_token")) return this.stopAttemptPolling();
    const id = this.attemptId;
    this.attemptBusy = true;
    try {
      const res = await apiRequest<{ attempt: { status: string; tabSwitchCount?: number } }>(
        `/assessment/attempt/${id}`,
        {},
        0
      );
      if (this.attemptId !== id) return;
      const status = res.attempt.status;
      const prev = this.lastStatus;
      this.lastStatus = status;

      if (status === "MALPRACTICE_LOCKED" && prev !== null && prev !== "MALPRACTICE_LOCKED") {
        this.fire("proctor:locked", { count: res.attempt.tabSwitchCount ?? 2, message: LOCK_MESSAGE });
      } else if (
        prev === "MALPRACTICE_LOCKED" &&
        (status === "ROUND_1_IN_PROGRESS" || status === "ROUND_2_IN_PROGRESS")
      ) {
        this.fire("proctor:unlocked", { attemptId: id, message: UNLOCK_MESSAGE });
      } else if (status === "DISQUALIFIED" && prev !== "DISQUALIFIED") {
        this.fire("proctor:disqualified", { attemptId: id, message: DISQ_MESSAGE });
      }

      if (status === "COMPLETED" || status === "DISQUALIFIED") this.stopAttemptPolling();
    } catch {
      // transient network / cold-start error: try again on next tick
    } finally {
      this.attemptBusy = false;
    }
  }

  // ---------- admin ----------
  private startAdminPolling() {
    if (this.adminTimer) return;
    this.pollAdmin();
    this.adminTimer = setInterval(() => this.pollAdmin(), ADMIN_POLL_MS);
  }

  private stopAdminPolling() {
    if (this.adminTimer) clearInterval(this.adminTimer);
    this.adminTimer = null;
    this.knownAlertIds.clear();
    this.knownCameraIds.clear();
  }

  private async pollAdmin() {
    if (this.adminBusy) return;
    if (!localStorage.getItem("izeon_token")) return this.stopAdminPolling();
    this.adminBusy = true;
    try {
      const [alertsRes, cameraRes] = await Promise.all([
        apiRequest<{ alerts: any[] }>("/admin/pending-alerts", {}, 0),
        apiRequest<{ requests: any[] }>("/admin/camera-requests", {}, 0),
      ]);

      // malpractice alerts
      const currentAlertIds = new Set<string>(alertsRes.alerts.map((a) => a.logId));
      for (const alert of alertsRes.alerts) {
        if (!this.knownAlertIds.has(alert.logId)) this.fire("admin:malpractice_alert", alert);
      }
      let resolved = false;
      for (const id of this.knownAlertIds) if (!currentAlertIds.has(id)) resolved = true;
      this.knownAlertIds = currentAlertIds;
      if (resolved) this.fire("admin:action_resolved", {});

      // camera help requests
      const currentCameraIds = new Set<string>(cameraRes.requests.map((r) => r.id));
      for (const r of cameraRes.requests) {
        if (!this.knownCameraIds.has(r.id)) {
          this.fire("admin:camera_help_request", {
            studentId: r.id,
            studentName: r.name,
            studentEmail: r.email,
            college: r.college || "Not Specified",
            reason: r.cameraHelpReason || "Webcam failed or permission blocked in browser",
            timestamp: r.cameraHelpRequestedAt,
          });
        }
      }
      for (const id of this.knownCameraIds) {
        if (!currentCameraIds.has(id)) {
          this.fire("admin:camera_exemption_confirmed", { studentId: id, allowWithoutCamera: true });
        }
      }
      this.knownCameraIds = currentCameraIds;
    } catch {
      // transient error: retry next tick
    } finally {
      this.adminBusy = false;
    }
  }
}

let socket: PollingSocket | null = null;

export const getSocket = (): PollingSocket => {
  if (!socket) socket = new PollingSocket();
  return socket;
};
