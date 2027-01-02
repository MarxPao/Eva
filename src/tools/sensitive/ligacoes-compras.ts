import { z } from 'zod';
import { execFile } from 'child_process';
import { promisify } from 'util';
import { ToolDefinition } from '../../core/tools/types';
import { actionsStore, ContactItem, normalizeBrazilianPhone } from '../../core/memory/actions-store';
import { pickSingleTarget } from '../ambiguity';

const execFileAsync = promisify(execFile);

/**
 * Abre uma URL ou protocolo do sistema (https://, tel:, whatsapp://) no Windows/macOS/Linux
 * de forma segura (sem shell injection via execFile).
 */
export function launchSystemUri(uri: string): Promise<{ launched: boolean; method: string; error?: string }> {
  return new Promise((resolve) => {
    if (!uri || !/^(https?:\/\/|tel:|whatsapp:\/\/)/i.test(uri)) {
      resolve({ launched: false, method: 'blocked', error: 'Esquema de URI não permitido.' });
      return;
    }

    if (process.platform === 'win32') {
      // cmd /c start "" "<uri>" abre no app/navegador padrão do Windows (inclusive Phone Link / WhatsApp)
      execFile('cmd.exe', ['/c', 'start', '', uri], { windowsHide: true }, (err) => {
        if (err) {
          resolve({ launched: false, method: 'win32_start', error: err.message });
        } else {
          resolve({ launched: true, method: 'win32_start' });
        }
      });
      return;
    }

    const cmd = process.platform === 'darwin' ? 'open' : 'xdg-open';
    execFile(cmd, [uri], (err) => {
      if (err) resolve({ launched: false, method: cmd, error: err.message });
      else resolve({ launched: true, method: cmd });
    });
  });
}

async function tryAdbAndroidCall(telUri: string): Promise<{ usedAdb: boolean; device?: string; error?: string }> {
  try {
    const { stdout } = await execFileAsync('adb', ['devices'], { timeout: 2500, windowsHide: true });
    const lines = stdout
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l && !l.startsWith('List of devices') && l.endsWith('\tdevice'));
    if (lines.length === 0) return { usedAdb: false };

    const deviceId = lines[0].split('\t')[0];
    await execFileAsync(
      'adb',
      ['-s', deviceId, 'shell', 'am', 'start', '-a', 'android.intent.action.CALL', '-d', telUri],
      { timeout: 4000, windowsHide: true }
    );
    return { usedAdb: true, device: deviceId };
  } catch (err: any) {
    return { usedAdb: false, error: err?.message };
  }
}

export interface ShoppingAppMeta {
  id: string;
  nome: string;
  buildUrl: (query: string) => string;
}

export const SHOPPING_APPS: Record<string, ShoppingAppMeta> = {
  mercadolivre: {
    id: 'mercadolivre',
    nome: 'Mercado Livre',
    buildUrl: (q) => `https://lista.mercadolivre.com.br/${encodeURIComponent(q.trim()).replace(/%20/g, '-')}`,
  },
  amazon: {
    id: 'amazon',
    nome: 'Amazon Brasil',
    buildUrl: (q) => `https://www.amazon.com.br/s?k=${encodeURIComponent(q.trim())}`,
  },
  ifood: {
    id: 'ifood',
    nome: 'iFood',
    buildUrl: (q) => `https://www.ifood.com.br/busca?q=${encodeURIComponent(q.trim())}`,
  },
  shopee: {
    id: 'shopee',
    nome: 'Shopee',
    buildUrl: (q) => `https://shopee.com.br/search?keyword=${encodeURIComponent(q.trim())}`,
  },
  magalu: {
    id: 'magalu',
    nome: 'Magazine Luiza',
    buildUrl: (q) => `https://www.magazineluiza.com.br/busca/${encodeURIComponent(q.trim())}/`,
  },
  carrefour: {
    id: 'carrefour',
    nome: 'Carrefour Mercado',
    buildUrl: (q) => `https://mercado.carrefour.com.br/busca/${encodeURIComponent(q.trim())}`,
  },
  google_shopping: {
    id: 'google_shopping',
    nome: 'Google Shopping',
    buildUrl: (q) => `https://www.google.com/search?tbm=shop&q=${encodeURIComponent(q.trim())}`,
  },
};

export function resolveShoppingApp(raw?: string): ShoppingAppMeta {
  const norm = (raw || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]/g, '');

  if (norm.includes('ifood') || norm.includes('comida') || norm.includes('restaurante') || norm.includes('delivery')) {
    return SHOPPING_APPS.ifood;
  }
  if (norm.includes('amazon')) return SHOPPING_APPS.amazon;
  if (norm.includes('shopee')) return SHOPPING_APPS.shopee;
  if (norm.includes('magalu') || norm.includes('magazine')) return SHOPPING_APPS.magalu;
  if (norm.includes('carrefour')) return SHOPPING_APPS.carrefour;
  if (norm.includes('google')) return SHOPPING_APPS.google_shopping;
  return SHOPPING_APPS.mercadolivre;
}

// =========================================================================
// 1. GERENCIAR CONTATOS LOCAIS (LOW RISK)
// =========================================================================

export const GerenciarContatosSchema = z.object({
  acao: z.enum(['adicionar', 'listar', 'buscar', 'remover']).describe('Ação na agenda local de contatos da EVA'),
  nome: z.string().optional().describe('Nome do contato (ex: "Mãe", "João Silva", "Dentista")'),
  telefone: z.string().optional().describe('Telefone com DDD (ex: "32 99988-7766")'),
  apelido: z.string().optional().describe('Apelido opcional (ex: "Amor", "Trabalho")'),
  categoria: z.string().optional().describe('Categoria (ex: "Família", "Trabalho", "Serviços")'),
  whatsapp: z.boolean().optional().describe('Se o número tem WhatsApp (padrão true)'),
});

export type GerenciarContatosParams = z.infer<typeof GerenciarContatosSchema>;

function pickContact(name: string, notFoundMessage: string) {
  return pickSingleTarget(
    actionsStore.findContactCandidates(name),
    (c: ContactItem) => `${c.nome}, telefone ${c.telefoneFormatado}`,
    notFoundMessage
  );
}

const looksLikePhone = (text: string) => text.replace(/\D+/g, '').length >= 3 && !/[a-zA-Z]{2,}/.test(text);

function pickCallContact(name: string) {
  return pickContact(
    name,
    `Não encontrei "${name}" na sua agenda local. Me diga o número com DDD para eu salvar ou discar direto.`
  );
}

/** O que um "adicionar" trocaria em um contato já salvo; vazio para contato novo ou sem conflito. */
function describeContactChanges(p: GerenciarContatosParams): { nome: string; changes: string[] } | null {
  const existing = p.acao === 'adicionar' && p.nome && p.telefone ? actionsStore.findContactExact(p.nome) : null;
  if (!existing) return null;
  const changes: string[] = [];
  const phone = normalizeBrazilianPhone(p.telefone!);
  if (phone.digits && phone.digits !== existing.telefone) {
    changes.push(`o telefone de ${existing.telefoneFormatado} para ${phone.formatted}`);
  }
  const nickname = p.apelido?.trim();
  if (nickname && existing.apelido && nickname !== existing.apelido) {
    changes.push(`o apelido de "${existing.apelido}" para "${nickname}"`);
  }
  const category = p.categoria?.trim();
  if (category && category !== existing.categoria) {
    changes.push(`a categoria de "${existing.categoria}" para "${category}"`);
  }
  if (p.whatsapp !== undefined && p.whatsapp !== existing.whatsapp) {
    changes.push(p.whatsapp ? 'o número para "com WhatsApp"' : 'o número para "sem WhatsApp"');
  }
  return changes.length > 0 ? { nome: existing.nome, changes } : null;
}

export const gerenciarContatosTool: ToolDefinition<GerenciarContatosParams, any> = {
  name: 'gerenciar_contatos',
  description: 'Adiciona, lista, busca ou remove contatos e telefones salvos localmente na agenda da EVA. Remover ou trocar o telefone de um contato existente requer confirmação do usuário.',
  sensitivity: 'low',
  requiresConfirmation: (p) => (p.acao === 'remover' && !!p.nome) || describeContactChanges(p) !== null,
  resolveTarget: (params) => {
    if (params.acao !== 'remover' || !params.nome) return { params };
    const picked = pickContact(params.nome, `Contato "${params.nome}" não encontrado na agenda.`);
    return 'target' in picked ? { params: { ...params, nome: picked.target.id } } : picked;
  },
  confirmationPrompt: (p) => {
    const change = describeContactChanges(p);
    if (change) return `${change.nome} já está na sua agenda. Posso trocar ${change.changes.join(' e ')}?`;
    const c = actionsStore.findContactCandidates(p.nome || '')[0];
    return c ? `Posso apagar o contato ${c.nome}, telefone ${c.telefoneFormatado}?` : 'Posso apagar o contato?';
  },
  schema: GerenciarContatosSchema,
  execute: async (params) => {
    switch (params.acao) {
      case 'adicionar': {
        if (!params.nome || !params.telefone) {
          return { sucesso: false, mensagem: 'Informe o nome e o número de telefone com DDD para salvar o contato.' };
        }
        const saved = actionsStore.upsertContact({
          nome: params.nome,
          telefone: params.telefone,
          apelido: params.apelido,
          categoria: params.categoria,
          whatsapp: params.whatsapp,
        });
        return {
          sucesso: true,
          acao: 'contato_salvo',
          contato: saved,
        };
      }
      case 'buscar':
      case 'listar': {
        const list = actionsStore.listContacts(params.nome || params.telefone);
        return {
          sucesso: true,
          total: list.length,
          contatos: list,
        };
      }
      case 'remover': {
        if (!params.nome) {
          return { sucesso: false, mensagem: 'Informe o nome do contato a remover.' };
        }
        const removed = actionsStore.removeContact(params.nome);
        return removed
          ? { sucesso: true, acao: 'contato_removido', contato: removed }
          : { sucesso: false, mensagem: `Contato "${params.nome}" não encontrado na agenda.` };
      }
    }
  },
};

// =========================================================================
// 2. REALIZAR LIGAÇÃO (SENSITIVE — CONFIRMAÇÃO EXPLICITA VIA SAFETYGATE)
// =========================================================================

export const RealizarLigacaoSchema = z.object({
  destinatario: z.string().min(2).describe('Nome do contato salvo na agenda (ex: "Mãe") ou número de telefone direto (ex: "32 99988-7766")'),
  canal: z.enum(['auto', 'telefone', 'whatsapp', 'adb']).optional().describe('Canal da chamada: "auto" (tenta Android ADB ou discador tel: do PC), "telefone" (Vincular ao Celular/tel:), "whatsapp" (abre WhatsApp) ou "adb" (disca direto no Android USB)'),
  mensagemWhatsapp: z.string().optional().describe('Texto opcional se for abrir conversa/chamada no WhatsApp'),
});

export type RealizarLigacaoParams = z.infer<typeof RealizarLigacaoSchema>;

export const realizarLigacaoTool: ToolDefinition<RealizarLigacaoParams, any> = {
  name: 'realizar_ligacao',
  description: 'Disca ou inicia ligação para um contato da agenda ou número de telefone via celular Android (ADB), discador do Windows (Vincular ao Celular / tel:) ou WhatsApp. Requer confirmação do usuário.',
  sensitivity: 'high',
  requiresConfirmation: true,
  resolveTarget: (params) => {
    const name = params.destinatario.trim();
    if (looksLikePhone(name)) return { params };
    const picked = pickCallContact(name);
    return 'target' in picked ? { params: { ...params, destinatario: picked.target.nome } } : picked;
  },
  confirmationPrompt: (p) =>
    `Posso iniciar a ligação para ${p.destinatario}${p.canal && p.canal !== 'auto' ? ` via ${p.canal}` : ''}${p.canal === 'whatsapp' && p.mensagemWhatsapp ? ` com a mensagem "${p.mensagemWhatsapp}"` : ''} agora?`,
  schema: RealizarLigacaoSchema,
  execute: async (params) => {
    const rawDest = params.destinatario.trim();

    let nome = rawDest;
    let rawPhone = rawDest;

    if (!looksLikePhone(rawDest)) {
      const picked = pickCallContact(rawDest);
      if (!('target' in picked)) return picked.response;
      nome = picked.target.nome;
      rawPhone = picked.target.telefone;
    }

    const phone = normalizeBrazilianPhone(rawPhone);
    if (!phone.digits) {
      return { sucesso: false, mensagem: `Número inválido para "${rawDest}".` };
    }

    const canal = params.canal || 'auto';
    let url = phone.telUri;
    let canalUsado = 'telefone';
    let launchNote = '';

    if (canal === 'whatsapp') {
      const msgParam = params.mensagemWhatsapp ? `?text=${encodeURIComponent(params.mensagemWhatsapp)}` : '';
      url = `https://wa.me/${phone.waNumber}${msgParam}`;
      canalUsado = 'whatsapp';
      const launch = await launchSystemUri(url);
      launchNote = launch.launched
        ? 'WhatsApp aberto no computador pronto para iniciar a chamada.'
        : 'Link do WhatsApp preparado no painel da EVA.';
    } else if (canal === 'adb' || canal === 'auto') {
      const adb = await tryAdbAndroidCall(phone.telUri);
      if (adb.usedAdb) {
        canalUsado = 'adb';
        launchNote = `Ligação iniciada diretamente no celular Android (${adb.device}).`;
      } else if (canal === 'adb') {
        const launch = await launchSystemUri(phone.telUri);
        canalUsado = 'telefone';
        launchNote = launch.launched
          ? 'Nenhum celular Android detectado via ADB; abri o discador padrão (Vincular ao Celular).'
          : 'Nenhum celular Android conectado via ADB.';
      } else {
        const launch = await launchSystemUri(phone.telUri);
        canalUsado = 'telefone';
        launchNote = launch.launched
          ? 'Discador do Windows / Vincular ao Celular acionado.'
          : 'Link de discagem preparado no painel da EVA.';
      }
    } else {
      const launch = await launchSystemUri(phone.telUri);
      canalUsado = 'telefone';
      launchNote = launch.launched
        ? 'Discador do Windows / Vincular ao Celular acionado.'
        : 'Link de discagem preparado no painel da EVA.';
    }

    const log = actionsStore.logAction({
      tipo: 'ligacao',
      app: canalUsado,
      titulo: `Ligação para ${nome}`,
      detalhe: launchNote,
      destino: phone.formatted,
      url,
      status: 'executado',
    });

    return {
      sucesso: true,
      acao: 'ligacao_iniciada',
      nome,
      telefone: phone.formatted,
      canal: canalUsado,
      url,
      detalhe: launchNote,
      registroId: log.id,
    };
  },
};

// =========================================================================
// 3. ACIONAR COMPRA EM APPS (MODO SEGURO — CONFIRMAÇÃO EXPLICITA VIA SAFETYGATE)
// =========================================================================

export const AcionarCompraAppSchema = z.object({
  produto: z.string().min(2).describe('Produto, item ou prato que o usuário quer comprar/pedir (ex: "café em grãos 1kg", "pizza margherita", "cabo USB-C")'),
  app: z
    .enum(['mercadolivre', 'amazon', 'ifood', 'shopee', 'magalu', 'carrefour', 'google_shopping'])
    .optional()
    .describe('App ou loja desejada (padrão: ifood para comida/delivery ou mercadolivre para produtos)'),
  quantidade: z.string().optional().describe('Quantidade desejada (ex: "2 unidades", "1 kg")'),
  observacao: z.string().optional().describe('Detalhes extras (ex: "entrega rápida", "sem cebola", "marca Melitta")'),
});

export type AcionarCompraAppParams = z.infer<typeof AcionarCompraAppSchema>;

export const acionarCompraAppTool: ToolDefinition<AcionarCompraAppParams, any> = {
  name: 'acionar_compra_app',
  description: 'Modo Seguro de compras em apps (iFood, Mercado Livre, Amazon, Shopee, Magalu, Carrefour): prepara e abre a página/app já no produto ou restaurante escolhido para o usuário revisar o preço e confirmar o pagamento. Sempre requer confirmação explícita antes de abrir.',
  sensitivity: 'high',
  requiresConfirmation: true,
  confirmationPrompt: (p) => {
    const app = p.app ? resolveShoppingApp(p.app).nome : 'o app escolhido';
    return `Posso abrir ${app} para você comprar "${p.produto}"${p.quantidade ? ` (${p.quantidade})` : ''} e revisar o pagamento?`;
  },
  schema: AcionarCompraAppSchema,
  execute: async (params) => {
    const isFoodHint = /\b(pizza|hamburguer|lanche|sushi|acai|marmita|almoco|jantar|pastel|esfiha|comida|refrigerante|sorvete|restaurante|delivery)\b/i.test(
      params.produto.normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    );
    const chosenApp = params.app
      ? resolveShoppingApp(params.app)
      : isFoodHint
        ? SHOPPING_APPS.ifood
        : SHOPPING_APPS.mercadolivre;

    const searchQuery = [params.produto, params.observacao].filter(Boolean).join(' ').trim();
    const url = chosenApp.buildUrl(searchQuery);
    const launch = await launchSystemUri(url);

    const detalheParts = [
      params.quantidade ? `Qtd: ${params.quantidade}` : null,
      params.observacao ? `Obs: ${params.observacao}` : null,
      launch.launched
        ? `Aberto no ${chosenApp.nome} pronto para você revisar e concluir o pagamento.`
        : `Link pronto para abrir no ${chosenApp.nome}.`,
    ].filter(Boolean);

    const log = actionsStore.logAction({
      tipo: 'compra',
      app: chosenApp.id,
      titulo: `${chosenApp.nome}: ${params.produto}`,
      detalhe: detalheParts.join(' · '),
      destino: chosenApp.nome,
      url,
      status: 'executado',
    });

    return {
      sucesso: true,
      acao: 'compra_aberta_modo_seguro',
      app: chosenApp.nome,
      appId: chosenApp.id,
      produto: params.produto,
      quantidade: params.quantidade || '1',
      url,
      abertoNoSistema: launch.launched,
      registroId: log.id,
      mensagem: `Abri "${params.produto}" no ${chosenApp.nome} para você escolher e confirmar o pagamento com segurança.`,
    };
  },
};
