// API contract: GET /pages/{pageKey} -> object with the same shape as MOCK_PAGE_DATA[pageKey]
const PageDataService = {
  async get(pageKey) {
    if (APP_CONFIG.USE_MOCK) return MOCK_PAGE_DATA[pageKey] || null;
    return ApiClient.get(APP_CONFIG.ENDPOINTS.pageData(pageKey));
  },
};
