import { NativeModules, Platform, TurboModuleRegistry } from "react-native";
import {
  type ImageAttachmentMetadata,
  type ResolvedLocalImageMetadata,
  extensionForAttachment,
  sanitizeBlobId,
} from "../shared/session-inputs";
import {
  isElectronDesktopRuntime,
  readDesktopAttachmentBase64,
  readIndexedDbAttachmentBase64,
  writeDesktopAttachmentBase64,
  writeIndexedDbAttachmentBase64,
} from "./web";

interface ExpoFileSystemModuleLike {
  readonly cacheDirectory?: string | null;
  makeDirectoryAsync?: (uri: string, options?: { intermediates?: boolean }) => Promise<void>;
  readAsStringAsync?: (uri: string, options?: { encoding?: string }) => Promise<string>;
  writeAsStringAsync?: (
    uri: string,
    contents: string,
    options?: { encoding?: string },
  ) => Promise<void>;
}

function resolveNativeFileSystem(): ExpoFileSystemModuleLike | null {
  if (Platform.OS === "web") return null;

  try {
    const expoModules = (globalThis as unknown as {
      expo?: { modules?: Record<string, unknown> };
    }).expo?.modules;
    if (expoModules) {
      for (const name of ["ExponentFileSystem", "FileSystem"]) {
        const mod = expoModules[name] as ExpoFileSystemModuleLike | undefined;
        if (mod && typeof mod.readAsStringAsync === "function") return mod;
      }
    }
  } catch {
    // Fall through to NativeModules / TurboModuleRegistry.
  }

  try {
    if (TurboModuleRegistry && typeof TurboModuleRegistry.get === "function") {
      for (const name of ["ExponentFileSystem", "FileSystem"]) {
        const mod = TurboModuleRegistry.get(name) as ExpoFileSystemModuleLike | null;
        if (mod && typeof mod.readAsStringAsync === "function") return mod;
      }
    }
  } catch {
    // Fall through to legacy NativeModules.
  }

  try {
    const nm = NativeModules as Record<string, ExpoFileSystemModuleLike | undefined> | undefined;
    if (nm) {
      for (const name of ["ExponentFileSystem", "FileSystem"]) {
        const mod = nm[name];
        if (mod && typeof mod.readAsStringAsync === "function") return mod;
      }
    }
  } catch {
    // Ignore lookup failure.
  }

  return null;
}

function toFileUri(pathOrUri: string): string {
  if (pathOrUri.startsWith("file://") || pathOrUri.startsWith("content://")) return pathOrUri;
  return pathOrUri.startsWith("/") ? `file://${pathOrUri}` : `file:///${pathOrUri}`;
}

function fileUriToLocalPath(uri: string): string {
  if (!uri.startsWith("file://")) return uri;
  return uri.slice("file://".length);
}

function estimateBase64Bytes(base64: string): number {
  const padding = base64.endsWith("==") ? 2 : base64.endsWith("=") ? 1 : 0;
  return Math.max(0, Math.floor((base64.length * 3) / 4) - padding);
}

/** Reads an image attachment's raw base64 payload from the current platform's Paseo attachment store. */
export async function readLocalImageAttachmentBase64(
  meta: ImageAttachmentMetadata,
): Promise<string | null> {
  if (Platform.OS === "web") {
    if (meta.storageType === "desktop-file") {
      return await readDesktopAttachmentBase64(meta.storageKey);
    }
    if (meta.storageType === "web-indexeddb") {
      return await readIndexedDbAttachmentBase64(meta.storageKey || meta.id);
    }
    return null;
  }

  const fs = resolveNativeFileSystem();
  if (!fs || typeof fs.readAsStringAsync !== "function") return null;
  try {
    const uri = toFileUri(meta.storageKey);
    const b64 = await fs.readAsStringAsync(uri, { encoding: "base64" });
    return typeof b64 === "string" && b64.length > 0 ? b64 : null;
  } catch {
    return null;
  }
}

/** Materializes a synced image attachment into this platform's local Paseo attachment store. */
export async function writeLocalImageAttachmentBase64(input: {
  id: string;
  mimeType: string;
  fileName?: string | null;
  base64: string;
}): Promise<ResolvedLocalImageMetadata | null> {
  const ext = extensionForAttachment(input.fileName, input.mimeType);

  if (Platform.OS === "web") {
    if (isElectronDesktopRuntime()) {
      const saved = await writeDesktopAttachmentBase64({
        attachmentId: input.id,
        base64: input.base64,
        extension: ext,
      });
      if (!saved) return null;
      return {
        storageType: "desktop-file",
        storageKey: saved.path,
        byteSize: saved.byteSize ?? estimateBase64Bytes(input.base64),
      };
    }

    const saved = await writeIndexedDbAttachmentBase64({
      attachmentId: input.id,
      base64: input.base64,
      mimeType: input.mimeType,
      fileName: input.fileName ?? null,
    });
    if (!saved) return null;
    return {
      storageType: "web-indexeddb",
      storageKey: saved.storageKey,
      byteSize: saved.byteSize,
    };
  }

  const fs = resolveNativeFileSystem();
  if (!fs || !fs.cacheDirectory || typeof fs.writeAsStringAsync !== "function") return null;
  try {
    const baseCache = fs.cacheDirectory.endsWith("/") ? fs.cacheDirectory : `${fs.cacheDirectory}/`;
    const dirUri = `${baseCache}paseo-native-attachments/`;
    if (typeof fs.makeDirectoryAsync === "function") {
      await fs.makeDirectoryAsync(dirUri, { intermediates: true }).catch(() => {});
    }
    const safeId = sanitizeBlobId(input.id);
    const targetUri = `${dirUri}${safeId}${ext}`;
    await fs.writeAsStringAsync(targetUri, input.base64, { encoding: "base64" });
    return {
      storageType: "native-file",
      storageKey: fileUriToLocalPath(targetUri),
      byteSize: estimateBase64Bytes(input.base64),
    };
  } catch {
    return null;
  }
}
