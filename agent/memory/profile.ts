import { defineMemory } from "eve/memory";
import {
  fileMemory,
  MemoryDocumentConflictError,
  type MemoryDocumentBackend,
} from "eve/memory/file";
import {
  preserveProfileMemoryCancellation,
  resolveProfileMemoryScope,
} from "../lib/profile-memory";
import {
  profileMemoryBackend,
  ProfileMemoryConflictError,
} from "@db/services/profile-memory";

const backend: MemoryDocumentBackend = {
  read: profileMemoryBackend.read,
  async write(input) {
    try {
      return await profileMemoryBackend.write(input);
    } catch (error) {
      if (error instanceof ProfileMemoryConflictError) {
        throw new MemoryDocumentConflictError(input.key);
      }
      throw error;
    }
  },
};

const provider = preserveProfileMemoryCancellation(fileMemory({ backend }));

export default defineMemory({
  description: "Remember stable facts and preferences about the current user.",
  provider,
  scope: resolveProfileMemoryScope,
});
