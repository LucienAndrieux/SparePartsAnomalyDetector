/**
 * Client du webhook n8n « Verify Anomaly Resolution ».
 *
 * n8n relit la ligne dans le Google Sheets et vérifie la règle de l'anomalie (en code, avec en plus
 * un LLM pour les commentaires), puis écrit lui-même le résultat dans Supabase
 * (resolved, resolved_by, verification_status…) avant de répondre.
 * Renvoie { confirmed, message } ; lève une erreur si la vérification n'a pas abouti
 * (réseau, timeout, réponse inattendue).
 */
export function createResolutionVerifier({ url, secret, timeoutMs = 60_000, fetch = globalThis.fetch }) {
  return async function verifyResolution({ anomalyId, rowNumber, anomalyType, fieldName, resolvedBy = null }) {
    const response = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Verify-Secret': secret },
      body: JSON.stringify({
        anomaly_id: anomalyId,
        row_number: rowNumber,
        anomaly_type: anomalyType,
        field_name: fieldName,
        resolved_by: resolvedBy,
      }),
      signal: AbortSignal.timeout(timeoutMs),
    })

    const payload = await response.json().catch(() => null)
    if (!response.ok || typeof payload?.confirmed !== 'boolean') {
      throw new Error(`Réponse inattendue du webhook de vérification (HTTP ${response.status})`)
    }

    return { confirmed: payload.confirmed, message: payload.message ?? null }
  }
}
