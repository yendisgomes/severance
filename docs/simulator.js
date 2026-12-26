window.SEV_SCENARIOS = {
  "simple": {
    "summary": "Pedido curto em um projeto Node.js sem workflow.config.json. A triagem pula o arquiteto e segue direto para implementação, verificação e uma revisão.",
    "command": "sev run \"Adicione divide(a, b) com erro para divisão por zero\" --worktree --open-pr",
    "config": null,
    "final": {
      "kind": "ok",
      "title": "passed · exit 0",
      "text": "Verificação aprovada e revisão sem problemas críticos. O PR em rascunho é aberto somente após esse resultado."
    },
    "steps": [
      {
        "phase": "Triagem",
        "title": "O pedido segue pelo caminho direto",
        "status": "ok",
        "label": "planMode: auto",
        "input": "Tarefa curta, com um único comportamento. O repositório não contém workflow.config.json.",
        "action": "sev run avalia a complexidade da tarefa. Como ela é simples, não chama o arquiteto. A flag --worktree cria um checkout isolado na branch sev/<slug>-<short-id>.",
        "artifacts": [
          ".workflow/worktrees/<run-id>/"
        ],
        "evidenceLabel": "Decisão",
        "evidence": "{\n  \"planning\": {\n    \"enabled\": false,\n    \"reason\": \"planMode auto: simple task\"\n  },\n  \"worktree\": \".workflow/worktrees/<run-id>\",\n  \"branch\": \"sev/<slug>-<short-id>\"\n}"
      },
      {
        "phase": "Implement",
        "title": "Implementação da mudança",
        "status": "ok",
        "label": "Ciclo 1/3",
        "input": "Objetivo da tarefa e, se existir, o contrato do projeto.",
        "action": "O adaptador padrão claude recebe o prompt com AW_PHASE=implement e altera o código e os testes dentro do worktree.",
        "artifacts": [
          ".workflow/prompts/<run-id>/cycle-1-implement.md"
        ],
        "evidenceLabel": "Ambiente do adaptador",
        "evidence": "AW_PHASE=implement\nAW_CYCLE=1\nAW_TASK=Adicione divide(a, b) com erro para divisão por zero"
      },
      {
        "phase": "Verify",
        "title": "Verificação zero-config",
        "status": "ok",
        "label": "exit 0",
        "input": "Diff do worktree e arquivos não rastreados.",
        "action": "A CLI detecta os comandos da stack, executa os guards padrão, classifica o risco como low e roda os comandos de verificação.",
        "artifacts": [
          ".workflow/last-receipt.json"
        ],
        "evidenceLabel": ".workflow/last-receipt.json (trecho)",
        "evidence": "{\n  \"configSource\": \"inferred\",\n  \"verifyCommands\": [\n    \"npm test\"\n  ],\n  \"riskLevel\": \"low\",\n  \"status\": \"passed\",\n  \"exitCode\": 0\n}"
      },
      {
        "phase": "Review",
        "title": "Revisão adversarial em contexto limpo",
        "status": "ok",
        "label": "approved",
        "input": "Objetivo, diff e recibo da verificação.",
        "action": "Um novo processo recebe AW_PHASE=review. Sem painel configurado e sem especialistas automáticos, um único revisor analisa a mudança.",
        "artifacts": [
          ".workflow/prompts/<run-id>/cycle-1-review.md"
        ],
        "evidenceLabel": "Veredito do revisor",
        "evidence": "{\n  \"approved\": true,\n  \"criticalIssues\": [],\n  \"summary\": \"Divisão por zero tratada e coberta por testes.\"\n}"
      },
      {
        "phase": "Entrega",
        "title": "Relatório e pull request",
        "status": "ok",
        "label": "passed · exit 0",
        "input": "Recibo aprovado e veredito positivo.",
        "action": "O relatório e o recibo são copiados para o checkout principal. Com --open-pr, a branch é enviada e um PR em rascunho é criado. A execução é registrada na telemetria.",
        "artifacts": [
          ".workflow/run-report.json",
          ".workflow/run-report.md",
          ".workflow/pr-body.md",
          ".workflow/telemetry.jsonl"
        ],
        "evidenceLabel": ".workflow/run-report.json (trecho)",
        "evidence": "{\n  \"status\": \"passed\",\n  \"exitCode\": 0,\n  \"cyclesUsed\": 1,\n  \"maxCycles\": 3\n}"
      }
    ]
  },
  "complex": {
    "summary": "Uma feature que abrange várias partes do sistema é dividida em slices. O segundo slice falha na primeira verificação e é corrigido antes de avançar.",
    "command": "sev run \"Criar exportação de relatórios\" --plan --worktree",
    "config": null,
    "final": {
      "kind": "ok",
      "title": "passed · exit 0",
      "text": "Todos os slices foram verificados e aprovados. Se a execução tivesse parado em um slice, sev run --resume continuaria dali, pulando os slices concluídos."
    },
    "steps": [
      {
        "phase": "Architect",
        "title": "O arquiteto divide a feature",
        "status": "ok",
        "label": "--plan",
        "input": "Tarefa completa e lista de arquivos do repositório.",
        "action": "--plan força a fase do arquiteto. Em um contexto novo, ele cria slices ordenados com arquivos esperados e critérios de aceite, sem implementar código.",
        "artifacts": [
          ".workflow/worktrees/<run-id>/",
          ".workflow/plan.json",
          ".workflow/state.json",
          ".workflow/progress.md"
        ],
        "evidenceLabel": ".workflow/plan.json (trecho)",
        "evidence": "{\n  \"summary\": \"Exportação de relatórios em CSV\",\n  \"slices\": [\n    {\n      \"id\": \"slice-1\",\n      \"title\": \"Gerar CSV\",\n      \"goal\": \"Criar o gerador de CSV\",\n      \"expectedFiles\": [\n        \"src/export.js\"\n      ],\n      \"acceptanceCriteria\": [\n        \"Gera CSV com cabeçalho\"\n      ]\n    },\n    {\n      \"id\": \"slice-2\",\n      \"title\": \"Adicionar endpoint\",\n      \"goal\": \"Expor o download do relatório\",\n      \"expectedFiles\": [\n        \"src/reports.js\"\n      ],\n      \"acceptanceCriteria\": [\n        \"Retorna o arquivo CSV\"\n      ],\n      \"verifyCommands\": [\n        \"npm test\"\n      ]\n    }\n  ]\n}"
      },
      {
        "phase": "Slice 1",
        "title": "Primeiro slice aprovado",
        "status": "ok",
        "label": "slice-1 · passed",
        "input": "Objetivo, arquivos esperados e critérios de aceite do slice-1.",
        "action": "O slice executa implementação, verificação e revisão. Como foi aprovado em um worktree, o Severance cria um commit de checkpoint.",
        "artifacts": [
          ".workflow/prompts/<run-id>-slice-<slice-id>/",
          ".workflow/last-receipt.json",
          ".workflow/progress.md",
          ".workflow/state.json"
        ],
        "evidenceLabel": ".workflow/state.json (trecho)",
        "evidence": "{\n  \"status\": \"running\",\n  \"completedSlices\": [\n    \"slice-1\"\n  ],\n  \"failedSliceId\": null\n}\n\ncommit: sev(slice-1): Gerar CSV"
      },
      {
        "phase": "Slice 2",
        "title": "A verificação falha no segundo slice",
        "status": "retry",
        "label": "exit 1",
        "input": "Objetivo do slice-2 e o handoff registrado em .workflow/progress.md.",
        "action": "O implementador cria o endpoint. Um comando de verificação falha, então a revisão não é chamada e os detalhes da falha seguem para o próximo ciclo.",
        "artifacts": [
          ".workflow/prompts/<run-id>-slice-slice-2/cycle-1-implement.md",
          ".workflow/last-receipt.json"
        ],
        "evidenceLabel": ".workflow/last-receipt.json (trecho)",
        "evidence": "{\n  \"status\": \"command_failed\",\n  \"exitCode\": 1,\n  \"riskLevel\": \"low\"\n}"
      },
      {
        "phase": "Slice 2",
        "title": "Correção e nova revisão",
        "status": "ok",
        "label": "Ciclo 2/3",
        "input": "Falhas exatas da verificação anterior.",
        "action": "No ciclo 2, o implementador corrige o problema. A verificação passa e um revisor novo aprova o slice. Em seguida, rodam os verifyCommands específicos do slice.",
        "artifacts": [
          ".workflow/prompts/<run-id>-slice-slice-2/cycle-2-implement.md",
          ".workflow/prompts/<run-id>-slice-slice-2/cycle-2-review.md",
          ".workflow/last-receipt.json"
        ],
        "evidenceLabel": "Veredito do revisor",
        "evidence": "{\n  \"approved\": true,\n  \"criticalIssues\": [],\n  \"summary\": \"Endpoint retorna o CSV esperado.\"\n}"
      },
      {
        "phase": "Entrega",
        "title": "Consolidação dos slices",
        "status": "ok",
        "label": "passed · exit 0",
        "input": "Resultados de todos os slices.",
        "action": "O segundo slice recebe seu checkpoint. O estado final e o relatório agregado listam cada slice, seus ciclos e o resultado.",
        "artifacts": [
          ".workflow/state.json",
          ".workflow/progress.md",
          ".workflow/run-report.json",
          ".workflow/run-report.md",
          ".workflow/telemetry.jsonl"
        ],
        "evidenceLabel": ".workflow/state.json (trecho)",
        "evidence": "{\n  \"status\": \"passed\",\n  \"completedSlices\": [\n    \"slice-1\",\n    \"slice-2\"\n  ],\n  \"failedSliceId\": null\n}"
      }
    ]
  },
  "risk": {
    "summary": "Uma migração de banco de dados interrompe a execução até uma pessoa aprovar. O cenário usa um painel de revisão configurado, com especialistas automáticos ativos.",
    "command": "sev run \"Adicione uma coluna de idioma à tabela de usuários\" --no-plan",
    "config": {
      "runner": {
        "implement": {
          "adapter": "claude"
        },
        "review": {
          "adapter": "codex"
        },
        "reviewPanel": [
          {
            "adapter": "claude",
            "label": "general-reviewer",
            "role": "general"
          }
        ],
        "reviewPanelMinRisk": "low"
      }
    },
    "final": {
      "kind": "ok",
      "title": "passed · exit 0",
      "text": "A primeira execução parou com exit 3. Após a aprovação humana, a nova execução passou pela verificação e recebeu aprovação unânime do painel e dos especialistas."
    },
    "steps": [
      {
        "phase": "Implement",
        "title": "Implementação da migração",
        "status": "ok",
        "label": "Ciclo 1/3",
        "input": "Tarefa com --no-plan e a configuração do painel em workflow.config.json.",
        "action": "O adaptador claude cria migrations/002_add_language.sql e atualiza o código relacionado. Este cenário roda no checkout atual, em uma branch de trabalho.",
        "artifacts": [
          ".workflow/prompts/<run-id>/cycle-1-implement.md"
        ],
        "evidenceLabel": "Arquivos alterados",
        "evidence": "migrations/002_add_language.sql\nsrc/users.js"
      },
      {
        "phase": "Verify",
        "title": "Alto risco interrompe a execução",
        "status": "human",
        "label": "exit 3",
        "input": "Diff contendo migrations/002_add_language.sql.",
        "action": "O caminho corresponde a migrations/** em highRiskPatterns. A verificação retorna exit 3, e a execução termina com needs_human_approval antes da revisão.",
        "artifacts": [
          ".workflow/last-receipt.json",
          ".workflow/run-report.json",
          ".workflow/run-report.md",
          ".workflow/telemetry.jsonl"
        ],
        "evidenceLabel": ".workflow/last-receipt.json (trecho)",
        "evidence": "{\n  \"riskLevel\": \"high\",\n  \"riskReasons\": [\n    \"migrations/002_add_language.sql matches high-risk pattern \\\"migrations/**\\\"\"\n  ],\n  \"highRiskAcknowledged\": false,\n  \"status\": \"high_risk_unapproved\",\n  \"exitCode\": 3\n}"
      },
      {
        "phase": "Aprovação",
        "title": "Uma pessoa aprova a mudança",
        "status": "human",
        "label": "decisão humana",
        "input": "Diff, motivo do risco e recibo apresentados à pessoa responsável.",
        "action": "Depois de analisar a mudança, a pessoa aprova explicitamente. Uma nova execução com --ack-high-risk permite que a verificação aceite o alto risco; os demais guards continuam valendo.",
        "artifacts": [],
        "evidenceLabel": "Comando após aprovação explícita",
        "evidence": "sev run \"Adicione uma coluna de idioma à tabela de usuários\" --no-plan --ack-high-risk"
      },
      {
        "phase": "Verify",
        "title": "Verificação com risco reconhecido",
        "status": "ok",
        "label": "exit 0",
        "input": "Diff da nova execução e --ack-high-risk.",
        "action": "Os guards e os comandos de verificação passam. O risco continua high, mas fica registrado como reconhecido.",
        "artifacts": [
          ".workflow/prompts/<run-id>/cycle-1-implement.md",
          ".workflow/last-receipt.json"
        ],
        "evidenceLabel": ".workflow/last-receipt.json (trecho)",
        "evidence": "{\n  \"configSource\": \"file\",\n  \"riskLevel\": \"high\",\n  \"highRiskAcknowledged\": true,\n  \"status\": \"passed\",\n  \"exitCode\": 0\n}"
      },
      {
        "phase": "Review",
        "title": "O painel rejeita o primeiro ciclo",
        "status": "retry",
        "label": "revisão rejeitada",
        "input": "Objetivo, diff e recibo de alto risco.",
        "action": "Além do revisor geral, o risco high adiciona o especialista security, e a migração adiciona o especialista data. Cada um roda em um processo novo com o adaptador de revisão, codex.",
        "artifacts": [
          ".workflow/prompts/<run-id>/cycle-1-review-1.md",
          ".workflow/prompts/<run-id>/cycle-1-review-2.md",
          ".workflow/prompts/<run-id>/cycle-1-review-3.md"
        ],
        "evidenceLabel": "Revisores (trecho)",
        "evidence": "{\n  \"reviewers\": [\n    {\n      \"label\": \"general-reviewer\",\n      \"role\": \"general\",\n      \"approved\": true\n    },\n    {\n      \"label\": \"security-specialist\",\n      \"role\": \"security\",\n      \"approved\": true\n    },\n    {\n      \"label\": \"data-specialist\",\n      \"role\": \"data\",\n      \"approved\": false,\n      \"criticalIssues\": [\n        \"A coluna NOT NULL precisa de um valor padrão para as linhas existentes.\"\n      ]\n    }\n  ]\n}"
      },
      {
        "phase": "Review",
        "title": "Correção e aprovação unânime",
        "status": "ok",
        "label": "Ciclo 2/3",
        "input": "Problema crítico prefixado com o rótulo do revisor: [data-specialist].",
        "action": "O implementador ajusta a migração. A verificação roda novamente e os três revisores analisam o novo diff em processos novos.",
        "artifacts": [
          ".workflow/prompts/<run-id>/cycle-2-implement.md",
          ".workflow/last-receipt.json",
          ".workflow/prompts/<run-id>/cycle-2-review-1.md",
          ".workflow/prompts/<run-id>/cycle-2-review-2.md",
          ".workflow/prompts/<run-id>/cycle-2-review-3.md"
        ],
        "evidenceLabel": "Veredito agregado",
        "evidence": "{\n  \"approved\": true,\n  \"criticalIssues\": [],\n  \"summary\": \"panel: 3/3 approved\"\n}"
      },
      {
        "phase": "Entrega",
        "title": "Relatório final da revisão",
        "status": "ok",
        "label": "passed · exit 0",
        "input": "Recibo aprovado e vereditos de todos os revisores.",
        "action": "O relatório registra papel, adaptador, modelo, aprovação e observações de cada revisor. sev pr-summary transforma essas evidências no corpo de um PR.",
        "artifacts": [
          ".workflow/run-report.json",
          ".workflow/run-report.md",
          ".workflow/telemetry.jsonl"
        ],
        "evidenceLabel": ".workflow/run-report.json (trecho)",
        "evidence": "{\n  \"status\": \"passed\",\n  \"exitCode\": 0,\n  \"cyclesUsed\": 2,\n  \"maxCycles\": 3\n}"
      }
    ]
  }
};
