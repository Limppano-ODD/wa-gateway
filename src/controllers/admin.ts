import { Hono } from "hono";
import { adminAuthMiddleware } from "../middlewares/auth.middleware";
import { humanAuthMiddleware } from "../middlewares/human-auth.middleware";
import { requestValidator } from "../middlewares/validation.middleware";
import { z } from "zod";
import { userDb, User } from "../database/db";
import { HTTPException } from "hono/http-exception";
import { readFileSync } from "fs";
import { join } from "path";
import { bridgeHub } from "../bridge/hub";
import { listarTenants, tenant as tenantDef, origemDoTenant, registrarTenant, IDENTIDADE } from "../bridge/config";
import { detalharCampos, ehSegredo, motivoNaoEditavel } from "../bridge/segredos";
import { estatisticas as estatisticasFila } from "../bridge/outbox";


type Variables = {
  user: User;
};

export const createAdminController = () => {
  const app = new Hono<{ Variables: Variables }>();

  // Humano: sessao do Entra primeiro, Basic como fallback da transicao.
  // Ver src/middlewares/human-auth.middleware.ts.
  app.use("*", humanAuthMiddleware());
  app.use("*", adminAuthMiddleware());

  // Get all users
  app.get("/users", async (c) => {
    const users = userDb.getAllUsers();
    // Remove password from response
    const sanitizedUsers = users.map(({ password, ...user }) => user);
    return c.json({
      data: sanitizedUsers,
    });
  });

  // Create new user
  const createUserSchema = z.object({
    username: z.string().min(3),
    password: z.string().min(4),
  });

  app.post(
    "/users",
    requestValidator("json", createUserSchema),
    async (c) => {
      const payload = c.req.valid("json");

      // Check if user already exists
      const existingUser = userDb.getUserByUsername(payload.username);
      if (existingUser) {
        throw new HTTPException(400, {
          message: "Username already exists",
        });
      }

      const user = userDb.createUser(payload.username, payload.password);
      const { password, ...sanitizedUser } = user;

      return c.json({
        data: sanitizedUser,
      });
    }
  );

  // Update user password
  const updatePasswordSchema = z.object({
    password: z.string().min(4),
  });

  app.put(
    "/users/:id/password",
    requestValidator("json", updatePasswordSchema),
    async (c) => {
      const userId = parseInt(c.req.param("id"));
      const payload = c.req.valid("json");

      const user = userDb.getUserById(userId);
      if (!user) {
        throw new HTTPException(404, {
          message: "User not found",
        });
      }

      if (user.is_admin === 1) {
        throw new HTTPException(400, {
          message: "Cannot change admin password through this endpoint",
        });
      }

      userDb.updateUserPassword(userId, payload.password);

      return c.json({
        data: {
          message: "Password updated successfully",
        },
      });
    }
  );

  // Update user session configuration
  const updateSessionConfigSchema = z.object({
    callback_url: z.string().url().optional().nullable(),
    webhook_auth_type: z.enum(["none", "basic", "oauth", "bearer"]).optional(),
    webhook_auth_username: z.string().optional().nullable(),
    webhook_auth_password: z.string().optional().nullable(),
    webhook_auth_token_url: z.string().url().optional().nullable(),
    webhook_auth_token: z.string().optional().nullable(),
    webhook_oauth_format: z.enum(["oauth2", "json"]).optional().nullable(),
  });

  app.put(
    "/users/:id/session-config",
    requestValidator("json", updateSessionConfigSchema),
    async (c) => {
      const userId = parseInt(c.req.param("id"));
      const payload = c.req.valid("json");

      const user = userDb.getUserById(userId);
      if (!user) {
        throw new HTTPException(404, {
          message: "User not found",
        });
      }

      if (user.is_admin === 1) {
        throw new HTTPException(400, {
          message: "Cannot update admin session configuration",
        });
      }

      if (payload.callback_url !== undefined) {
        userDb.updateUserCallbackUrl(userId, payload.callback_url);
      }

      // Update webhook authentication configuration
      const webhookAuthUpdates: any = {};
      if (payload.webhook_auth_type !== undefined) {
        webhookAuthUpdates.webhook_auth_type = payload.webhook_auth_type;
      }
      if (payload.webhook_auth_username !== undefined) {
        webhookAuthUpdates.webhook_auth_username = payload.webhook_auth_username;
      }
      if (payload.webhook_auth_password !== undefined) {
        webhookAuthUpdates.webhook_auth_password = payload.webhook_auth_password;
      }
      if (payload.webhook_auth_token_url !== undefined) {
        webhookAuthUpdates.webhook_auth_token_url = payload.webhook_auth_token_url;
      }
      if (payload.webhook_auth_token !== undefined) {
        webhookAuthUpdates.webhook_auth_token = payload.webhook_auth_token;
      }
      if (payload.webhook_oauth_format !== undefined) {
        webhookAuthUpdates.webhook_oauth_format = payload.webhook_oauth_format;
      }

      if (Object.keys(webhookAuthUpdates).length > 0) {
        userDb.updateUserWebhookAuth(userId, webhookAuthUpdates);
      }

      return c.json({
        data: {
          message: "Session configuration updated successfully",
        },
      });
    }
  );

  // Delete user
  app.delete("/users/:id", async (c) => {
    const userId = parseInt(c.req.param("id"));

    const user = userDb.getUserById(userId);
    if (!user) {
      throw new HTTPException(404, {
        message: "User not found",
      });
    }

    if (user.is_admin === 1) {
      throw new HTTPException(400, {
        message: "Cannot delete admin user",
      });
    }

    userDb.deleteUser(userId);

    return c.json({
      data: {
        message: "User deleted successfully",
      },
    });
  });

  // Bridge (Teams/WhatsApp) — tenants cadastrados, quem tá online agora, e
  // histórico recente de conexão/desconexão. Weslan pediu (15/09/2026) depois
  // de precisar caçar isso na mão via SSH+docker logs pra diagnosticar o bot
  // "industrial" ficando instável — visibilidade que já existia como dado
  // (bridgeHub.status(), listarTenants()) mas não tinha tela nenhuma.
  app.get("/bridge", async (c) => {
    return c.json({
      tenants: listarTenants(),
      online: bridgeHub.status(),
      eventos: bridgeHub.historico(),
      // fila: mensagem pendente/desistida por tenant (ver bridge/outbox.ts) —
      // "pending > 0 há um tempo" é o sinal direto de "esse bot não tá
      // respondendo", sem precisar caçar em log.
      fila: estatisticasFila(),
    });
  });

  // Detalhe de um inquilino. Os segredos saem MASCARADOS: a tela mostra os 4
  // ultimos caracteres, que bastam para conferir contra o cofre sem expor o
  // valor em captura de tela, historico de navegador ou ombro alheio.
  app.get("/bridge/:name", async (c) => {
    const name = c.req.param("name");
    const origem = origemDoTenant(name);
    if (!origem) return c.json({ success: false, error: "inquilino não encontrado" }, 404);

    const def = tenantDef(name)!;
    return c.json({
      success: true,
      name,
      channel: def.channel,
      origem,
      pontes: bridgeHub.status()[name] || 0,
      campos: detalharCampos(def.channel, def.config || {}, def.wsToken, IDENTIDADE),
      naoEditavel: motivoNaoEditavel(origem),
    });
  });

  // Revelar UM campo, por pedido explicito. Fica registrado quem pediu, de
  // qual inquilino e qual campo: mostrar segredo e evento de auditoria, nao
  // detalhe de interface. O valor vai no corpo da resposta e nunca na URL,
  // que seria gravada em log de proxy e no historico do navegador.
  app.post("/bridge/:name/revelar", async (c) => {
    const name = c.req.param("name");
    const origem = origemDoTenant(name);
    if (!origem) return c.json({ success: false, error: "inquilino não encontrado" }, 404);

    const corpo = await c.req.json().catch(() => ({}) as any);
    const campo = typeof corpo?.campo === "string" ? corpo.campo : "";
    if (!campo) return c.json({ success: false, error: "informe o campo" }, 400);

    const def = tenantDef(name)!;
    const valor = campo === "wsToken" ? def.wsToken : (def.config || {})[campo];
    if (valor === undefined) return c.json({ success: false, error: "campo não existe" }, 404);

    const quem = c.get("user");
    console.warn(
      JSON.stringify({
        tag: "wa_auth",
        event: "segredo_revelado",
        quem: (quem as any)?.username || (quem as any)?.email || "desconhecido",
        inquilino: name,
        campo,
      })
    );

    return c.json({ success: true, campo, valor: String(valor) });
  });

  // Alterar campos de um inquilino, inclusive girar segredo.
  //
  // So vale para inquilino de runtime: o de env e reconstruido do
  // BRIDGE_TENANTS a cada boot, entao salvar aqui daria "ok" e sumiria no
  // proximo deploy — pior que recusar.
  app.put("/bridge/:name", async (c) => {
    const name = c.req.param("name");
    const origem = origemDoTenant(name);
    if (!origem) return c.json({ success: false, error: "inquilino não encontrado" }, 404);

    const impedimento = motivoNaoEditavel(origem);
    if (impedimento) return c.json({ success: false, error: impedimento }, 409);

    const corpo = await c.req.json().catch(() => ({}) as any);
    const def = tenantDef(name)!;

    // Campo em branco mantem o valor atual. Sem isso, salvar a tela com um
    // segredo mascarado gravaria a mascara por cima do segredo de verdade.
    const novoConfig: Record<string, any> = { ...(def.config || {}) };
    for (const [chave, valor] of Object.entries(corpo?.config || {})) {
      if (typeof valor === "string" && valor.trim() === "") continue;
      novoConfig[chave] = valor;
    }
    const novoToken =
      typeof corpo?.wsToken === "string" && corpo.wsToken.trim() !== ""
        ? corpo.wsToken.trim()
        : def.wsToken;

    const r = registrarTenant(name, def.channel, novoToken, novoConfig);
    if (!r.ok) return c.json({ success: false, error: r.erro }, r.status as any);

    const quem = c.get("user");
    const alterados = Object.keys(corpo?.config || {}).filter(
      (k) => typeof corpo.config[k] === "string" && corpo.config[k].trim() !== ""
    );
    if (novoToken !== def.wsToken) alterados.push("wsToken");
    console.warn(
      JSON.stringify({
        tag: "wa_auth",
        event: "inquilino_alterado",
        quem: (quem as any)?.username || (quem as any)?.email || "desconhecido",
        inquilino: name,
        campos: alterados,
        // Nunca o valor: so quais campos mudaram.
        segredos: alterados.filter((k) => ehSegredo(def.channel, k)),
      })
    );

    return c.json({ success: true, alterados });
  });

  // Admin UI
  app.get("/", async (c) => {
    const htmlPath = join(__dirname, "../views/admin.html");
    const htmlContent = readFileSync(htmlPath, "utf-8");
    // Sem Cache-Control o navegador guarda esta pagina por heuristica propria
    // e continua mostrando a versao anterior depois de um deploy — o operador
    // ve a tela velha e conclui que o deploy nao subiu. O HTML e lido do disco
    // a cada pedido e pesa poucos KB, entao nao ha o que economizar guardando.
    c.header("Cache-Control", "no-store, must-revalidate");
    return c.html(htmlContent);
  });

  return app;
};
