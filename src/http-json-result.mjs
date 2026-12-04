function sendBadRequest(res, sendJson, error) {
  sendJson(res, 400, { error: String(error.message || error) });
}

export function sendJsonResult(res, sendJson, action) {
  try {
    sendJson(res, 200, action());
  } catch (error) {
    sendBadRequest(res, sendJson, error);
  }
}

export async function sendJsonResultAsync(res, sendJson, action) {
  try {
    sendJson(res, 200, await action());
  } catch (error) {
    sendBadRequest(res, sendJson, error);
  }
}

export function approvalRequiredBody(err) {
  return { ok: false, code: err.code, error: String(err.message || err), approval: err.approval || null, gate: err.gate || null };
}
