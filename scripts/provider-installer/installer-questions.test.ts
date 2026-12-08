/**
 * The installer's questions (plan 2026-12-06-installer-and-commands).
 *
 * Constructs covered:
 * - A model the catalog marks as blind to pictures is named before anything is written.
 * - Images, Google and Browserless are asked after voice and passed to the host executor.
 * - No question about the model provider: DeepSeek is the only one.
 */
import { describe, expect, it, vi } from "vitest";

import { runInteractiveInstaller } from "./installer.js";
import { dependencies, model, prompts } from "./installer.test-support.js";

describe("installer questions", () => {
  it("says before installing that a model cannot see pictures and stops on no", async () => {
    const blind = { ...model, supportsImageInput: false };
    const confirm = vi.fn().mockResolvedValue(false);
    const deps = dependencies({
      listModels: vi.fn().mockResolvedValue([blind]),
      prompts: prompts({ confirm }),
    });

    await expect(runInteractiveInstaller(deps)).rejects.toMatchObject({
      code: "OSINARA_INSTALL_MODEL_WITHOUT_IMAGES_DECLINED",
    });
    expect(confirm).toHaveBeenCalledWith(expect.stringContaining("не видит картинки"));
    expect(deps.validateModel).not.toHaveBeenCalled();
    expect(deps.executeInstallation).not.toHaveBeenCalled();
  });

  it("installs a model that cannot see pictures once the owner agrees", async () => {
    const blind = { ...model, supportsImageInput: false };
    const confirm = vi.fn().mockResolvedValueOnce(true).mockResolvedValue(false);
    const deps = dependencies({
      listModels: vi.fn().mockResolvedValue([blind]),
      prompts: prompts({ confirm }),
    });

    await runInteractiveInstaller(deps);

    expect(deps.executeInstallation).toHaveBeenCalledOnce();
  });

  it("does not ask about pictures for a model that sees them", async () => {
    const deps = dependencies();

    await runInteractiveInstaller(deps);

    const questions = vi.mocked(deps.prompts.confirm).mock.calls.map(([question]) => question);
    expect(questions.some((question) => question.includes("картинки"))).toBe(false);
  });

  it("asks about images, Google and Browserless after voice and passes the answers on", async () => {
    const select = vi
      .fn()
      .mockResolvedValueOnce("sslip-io")
      .mockResolvedValueOnce(model.id)
      .mockResolvedValueOnce("enable")
      .mockResolvedValueOnce("seedream-5.5")
      .mockResolvedValue("keep");
    const secret = vi
      .fn()
      .mockResolvedValueOnce("123456:Abc_def-123")
      .mockResolvedValueOnce("model-key")
      .mockResolvedValueOnce("fal:key");
    const deps = dependencies({ prompts: prompts({ secret, select }) });

    await runInteractiveInstaller(deps);

    expect(deps.validateFalKey).toHaveBeenCalledWith("fal:key", "seedream-5.5");
    expect(select.mock.calls.map(([question]) => question)).toEqual([
      "Выберите публичный адрес Мии",
      "Выберите модель",
      "Картинки (fal.ai): выключены",
      "Выберите модель картинок",
      expect.stringContaining("https://8-8-8-8.sslip.io/eve/v1/google-oauth/callback"),
      expect.stringContaining("Browserless (чтение страниц за капчей): выключен"),
    ]);
    expect(deps.executeInstallation).toHaveBeenCalledWith(
      expect.objectContaining({
        features: { images: { key: "fal:key", model: "seedream-5.5" } },
        integrationTokenEncryptionKey: "MDEyMzQ1Njc4OWFiY2RlZjAxMjM0NTY3ODlhYmNkZWY=",
      }),
    );
  });

  it("does not ask for a model provider: DeepSeek is the only one", async () => {
    const deps = dependencies();

    await runInteractiveInstaller(deps);

    const questions = vi.mocked(deps.prompts.select).mock.calls.map(([question]) => question);
    expect(questions).not.toContain("Выберите поставщика модели");
    expect(deps.listModels).toHaveBeenCalledWith("deepseek", "model-key");
  });
});
