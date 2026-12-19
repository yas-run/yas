import { startImageBuild, type Sandbox } from "@tensorlakeai/tensorlake";

export const imageName = "yas-ubuntu-26-04";

export function apiKey(): string {
  const key = process.env.TENSORLAKE_API_KEY;
  if (!key?.trim())
    throw new Error("Set TENSORLAKE_API_KEY before provisioning.");
  return key;
}

export async function startupFailure(
  sandbox: Pick<Sandbox, "sandboxId" | "info">,
  cause: unknown,
): Promise<Error> {
  const lines = [`Sandbox ${sandbox.sandboxId} failed startup.`];
  try {
    // A proxy 404 can mean the sandbox died after create returned Running.
    // Read the control plane to report the actual termination reason.
    const info = await sandbox.info();
    lines.push(
      JSON.stringify(
        {
          status: info.status,
          terminationReason: info.terminationReason,
          errorDetails: info.errorDetails,
          outcome: info.outcome,
          traceId: info.traceId,
        },
        null,
        2,
      ),
    );
  } catch (error) {
    lines.push(
      `Could not read sandbox state: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  lines.push(cause instanceof Error ? cause.message : String(cause));
  return new Error(lines.join("\n"), { cause });
}

export async function buildCasImage(
  dockerfilePath: string,
  registeredName: string,
) {
  const build = await startImageBuild(dockerfilePath, {
    registeredName,
    isPublic: false,
    cpus: 8,
    memoryMb: 16 * 1024,
    diskMb: 32 * 1024,
    verbose: true,
  });
  const result = await build.wait({ followLogs: true, verbose: true });
  // GPU sandboxes require a CAS image. Legacy template IDs are unusable.
  if (
    result.snapshotFormatVersion !== "content_addressed_streaming_v1" ||
    !result.id?.startsWith("image_")
  ) {
    throw new Error("Tensorlake did not return a registered CAS image.");
  }
  return { image: result.id, registeredName, metadata: result };
}
