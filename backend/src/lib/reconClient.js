// HTTP source of settlement files and bank statements (the mock gateway here; a real gateway's SFTP/API in production).

/**
 * @param {{ MOCKGW_URL: string, GATEWAY_TIMEOUT_MS: number }} config
 * @returns {import('../services/reconciliationService.js').ReconSource}
 */
export function createReconClient(config) {
  /** @param {string} path */
  async function get(path) {
    const res = await fetch(`${config.MOCKGW_URL}${path}`, {
      signal: AbortSignal.timeout(config.GATEWAY_TIMEOUT_MS),
    });
    if (!res.ok) throw new Error(`reconciliation source responded ${res.status}`);
    return res.json();
  }
  return {
    getSettlementFile: ({ gateway, date }) => get(`/gateways/${gateway}/settlement?date=${date}`),
    getBankStatement: ({ gateway, date }) =>
      get(`/gateways/${gateway}/bank-statement?date=${date}`),
  };
}
