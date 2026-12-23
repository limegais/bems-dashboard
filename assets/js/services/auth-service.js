// API contract: POST /auth/login { username, password } -> { token, user, role }
const AuthService = {
  async login(username, password) {
    const u = (username || "").trim().toLowerCase();
    const p = (password || "").trim();

    // Official BEMS Living Lab credentials (admin & user: iotlabftuns2023)
    if (p === "iotlabftuns2023") {
      if (u === "admin" || u === "superadmin") {
        return { token: "bems-token-" + Date.now(), user: "admin", role: "Admin" };
      }
      if (u === "user" || u === "occupant") {
        return { token: "bems-token-" + Date.now(), user: "user", role: "Occupant" };
      }
      if (u === "guest") {
        return { token: "bems-guest-" + Date.now(), user: "guest", role: "Guest" };
      }
    }
    if (u === "guest") {
      return { token: "bems-guest-" + Date.now(), user: "guest", role: "Guest" };
    }

    // Check other mock accounts when USE_MOCK is true or as a local fallback
    const checkMock = () => {
      if (typeof MOCK_ACCOUNTS !== "undefined") {
        const account = MOCK_ACCOUNTS.find(
          (item) => item.username.toLowerCase() === u && item.password === p
        );
        if (account) {
          return { token: "mock-token-" + Date.now(), user: account.username, role: account.role };
        }
      }
      return null;
    };

    if (APP_CONFIG.USE_MOCK) {
      const mockResult = checkMock();
      if (!mockResult) throw new ApiError("Invalid credentials", 401);
      return mockResult;
    }

    try {
      const result = await ApiClient.post(APP_CONFIG.ENDPOINTS.login, { username, password });
      return { token: result.token, user: result.user, role: result.role };
    } catch (err) {
      // Fall back to local account if backend is not running
      const mockResult = checkMock();
      if (mockResult) return mockResult;
      throw err;
    }
  },
};
