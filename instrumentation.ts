export async function register() {
  if (process.env.NEXT_RUNTIME !== "nodejs") return;

  const { resolvePublicDemoMode } = await import("./lib/public-demo");
  const resolution = resolvePublicDemoMode();

  if (resolution.mode === "invalid") {
    const message = `HAVENLY public DEMO configuration invalid (${resolution.reason}); API/admin/chat denied and integrations blocked`;
    if (process.env.NODE_ENV === "production") {
      // Fail closed for publish/runtime: do not allow invalid DEMO deployment to run.
      throw new Error(message);
    }
    console.error(message);
  }

  // DEMO and invalid never start Telegram (defense in depth;
  // telegram-runtime also denies when mustBlockIntegrations).
  if (resolution.mustBlockIntegrations) {
    return;
  }

  const { shouldStartTelegramFromInstrumentation } = await import(
    "./lib/telegram-runtime"
  );
  if (!shouldStartTelegramFromInstrumentation()) {
    return;
  }

  const { startTelegramChannel } = await import("./bot/telegram");
  await startTelegramChannel();
}
