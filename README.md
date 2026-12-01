# Sistema de Gestão — Eldorado Pesca

Aplicação completa de gestão comercial em uso diário (Web PWA + Desktop Electron), construída com sincronização em nuvem no **Supabase (PostgreSQL)** e funcionamento resiliente *offline-first* com IndexedDB.

## Principais Módulos

- **Gestão de Rifas e Ações:** Grade interativa de cotas, controle de reservas e pagamentos, prevenção de conflito concorrente via RPC atômica no PostgreSQL e apuração de ganhadores.
- **Controle de Boletos (Contas a Pagar):** Agenda mensal agrupada por vencimento, validação matemática de linhas digitáveis e códigos de barras no padrão **FEBRABAN** (Módulo 10 / Módulo 11 / fator de vencimento) e cópia rápida para pagamento bancário.
- **Agenda de Reservas (Pescaria e Rancho):** Calendário integrado de diárias, participantes, controle de sinais e saldos a receber.
- **Vales e Prêmios:** Controle de créditos de clientes, histórico de baixas parciais e trocas.
- **Folha de Ponto:** Registro de dias inteiros e meios períodos com cálculo automático de fechamento mensal e geração de relatório.
- **Cronograma de Conteúdo:** Planejamento mensal de publicações do Instagram com compactação de payload para baixo consumo de banda.

## Arquitetura e Tecnologias

- **Interface:** HTML5, CSS3, PWA (Service Worker + Manifest) e empacotamento Desktop com Electron.
- **Banco de Dados e Nuvem:** Supabase (PostgreSQL, Row Level Security multi-tenant, Realtime e Auth).
- **Persistência Local e Sincronização:** Dexie (IndexedDB), fila *Outbox* de sincronização offline e SQLite local para backup/desktop.
- **Deploy:** Publicação contínua via Vercel / GitHub Pages.
