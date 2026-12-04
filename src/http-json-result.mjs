function sendJsonError(res, sendJson, error, status = 400) {
  sendJson(res, status, { error: String(error.message || error) });
}

export function sendJsonResult(res, sendJson, action) {
  try {
    sendJson(res, 200, action());
  } catch (error) {
    sendJsonError(res, sendJson, error);
  }
}

export async function sendJsonResultAsync(res, sendJson, action, errorStatus = 400) {
  try {
    sendJson(res, 200, await action());
  } catch (error) {
    sendJsonError(res, sendJson, error, errorStatus);
  }
}

export function approvalRequiredBody(err) {
  return { ok: false, code: err.code, error: String(err.message || err), approval: err.approval || null, gate: err.gate || null };
}
