function authCookie(publicOrigin: string, name: string, sameSite: "strict" | "lax") {
  const secure = publicOrigin.startsWith("https:");
  return {
    name: secure ? `__Host-${name}` : name,
    options: { httpOnly: true, secure, sameSite, path: "/" },
  };
}

export const sessionCookieFor = (origin: string) => authCookie(origin, "octopi_session", "strict");
export const entraFlowCookieFor = (origin: string) => authCookie(origin, "octopi_entra_flow", "lax");
