# Fila do Antigravity: rodada da viagem (01/01/2027)

As tarefas abaixo são independentes e estão em ordem de prioridade.

**Áreas do Claude, não editar:** src/, tests/ existentes e firmware.

## Tarefas
1. `index.html`: há 77 usos de innerHTML. Todo valor vindo de contato, agenda, música, clima ou resposta da IA deve entrar como texto, não como HTML. Teste com nomes que contenham marcação.
2. `index.html`: conexão perdida, microfone negado e servidor fora do ar precisam de aviso claro e reconexão sem recarregar a página.
3. Este repositório é público: não escreva em lugar nenhum valor de rede, chave, telefone ou contato que encontrar.

## Regras
- Leia o AGENTS.md e os documentos de regras do repositório antes de começar. Regra do repositório vale mais que esta fila.
- Parta de `uniao-eva`. Use uma branch `antigravity/viagem-N` por tarefa (N = número abaixo) e envie ao GitHub assim que cada uma ficar pronta.
- Mexa só nos arquivos da tarefa. O Claude está trabalhando ao mesmo tempo em `claude/viagem-eva`: não edite as áreas dele.
- O dono está sem internet: não espere resposta. Na dúvida, escolha a opção mais segura e registre em "riscos".
- Confira se o defeito existe, escreva o teste, veja falhar, corrija a causa. Se não existir, registre isso e passe adiante.
- Rode só os testes ligados à mudança e os tipos. Teste que não rodou é "não testado", com o motivo.
- Não abra pull request, não junte branches, não apague branch nem teste, não publique, não troque dependências e não altere fluxos do GitHub.
- Nada de senha, chave, token ou dado de pessoa real em código, teste, log ou commit.
- Termine cada commit dizendo o que mudou, os testes que rodaram e o que ficou para depois.
- Acabou a fila: pare. Não invente tarefa nova.
