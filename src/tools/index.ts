import { ToolRegistry } from '../core/tools/tool-registry';
import { consultarClimaTool } from './low-risk/consultar-clima';
import { criarLembreteTool } from './low-risk/criar-lembrete';
import { consultarAgendaTool } from './low-risk/consultar-agenda';
import { buscarWebTool } from './low-risk/buscar-web';
import { consultarLogsSistemaTool } from './low-risk/consultar-logs-sistema';
import { consultarDataHoraTool } from './low-risk/consultar-data-hora';
import { tocarYoutubeTool, buscarYoutubeTool, controlarMidiaTool } from './low-risk/youtube-media';
import {
  salvarMemoriaTool,
  listarLembretesTool,
  buscarMemoriaTool,
  expandirMemoriaTool,
  compactarMemoriaTool,
} from './low-risk/memoria';
import {
  gerenciarEventosTool,
  gerenciarDespertadorTool,
  gerenciarCronometroTool,
  gerenciarTarefasTool,
  gerenciarComprasTool,
  gerenciarContasTool,
} from './low-risk/organizacao';
import { destrancarFechaduraTool } from './sensitive/destrancar-fechadura';
import { ligarDispositivoTool, desligarDispositivoTool } from './sensitive/dispositivos';
import {
  gerenciarContatosTool,
  realizarLigacaoTool,
  acionarCompraAppTool,
} from './sensitive/ligacoes-compras';

export const ALL_TOOLS = [
  consultarClimaTool,
  criarLembreteTool,
  consultarAgendaTool,
  gerenciarEventosTool,
  gerenciarDespertadorTool,
  gerenciarCronometroTool,
  gerenciarTarefasTool,
  gerenciarComprasTool,
  gerenciarContasTool,
  gerenciarContatosTool,
  realizarLigacaoTool,
  acionarCompraAppTool,
  buscarWebTool,
  consultarLogsSistemaTool,
  consultarDataHoraTool,
  tocarYoutubeTool,
  buscarYoutubeTool,
  controlarMidiaTool,
  salvarMemoriaTool,
  listarLembretesTool,
  buscarMemoriaTool,
  expandirMemoriaTool,
  compactarMemoriaTool,
  destrancarFechaduraTool,
  ligarDispositivoTool,
  desligarDispositivoTool,
];

export function createDefaultToolRegistry(): ToolRegistry {
  const registry = new ToolRegistry();
  registry.registerAll(ALL_TOOLS);
  return registry;
}

export {
  consultarClimaTool,
  criarLembreteTool,
  consultarAgendaTool,
  gerenciarEventosTool,
  gerenciarDespertadorTool,
  gerenciarCronometroTool,
  gerenciarTarefasTool,
  gerenciarComprasTool,
  gerenciarContasTool,
  buscarWebTool,
  consultarLogsSistemaTool,
  consultarDataHoraTool,
  tocarYoutubeTool,
  buscarYoutubeTool,
  controlarMidiaTool,
  salvarMemoriaTool,
  listarLembretesTool,
  buscarMemoriaTool,
  expandirMemoriaTool,
  compactarMemoriaTool,
  destrancarFechaduraTool,
  ligarDispositivoTool,
  desligarDispositivoTool,
  gerenciarContatosTool,
  realizarLigacaoTool,
  acionarCompraAppTool,
};
