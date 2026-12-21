/**
 * Eldorado Pesca & Lake - Sync Engine (Outbox Queue & Realtime Sync) (v2.1)
 * Processamento robusto de fila offline, RPCs atômicas, resolução de conflitos, deleções e idempotência.
 */

class SyncEngine {
  constructor() {
    this.isOnline = navigator.onLine;
    this.isSyncing = false;
    this.status = this.isOnline ? 'synced' : 'offline'; // 'synced', 'offline', 'syncing', 'conflict'
    this.conflicts = [];
    this.listeners = [];
    this.syncInterval = null;
    this.realtimeChannel = null;
    this._refreshTimer = null;
    this._queueTimer = null;
    this._lastRemoteFetch = 0;

    this.init();
  }

  debouncedProcessQueue(delayMs = 1500) {
    if (this._queueTimer) clearTimeout(this._queueTimer);
    this._queueTimer = setTimeout(() => {
      this.processQueue();
    }, delayMs);
  }

  init() {
    if (typeof window !== 'undefined' && window.addEventListener) {
      window.addEventListener('online', () => {
        console.log('[SyncEngine] Conexão restabelecida! Iniciando sincronização...');
        this.isOnline = true;
        this.updateStatus('syncing');
        this.initRealtimeSubscription();
        this.debouncedProcessQueue(300);
      });

      window.addEventListener('offline', () => {
        console.log('[SyncEngine] Conexão perdida. Modo offline ativado.');
        this.isOnline = false;
        this.updateStatus('offline');
      });

      window.addEventListener('pageshow', () => {
        if (typeof navigator !== 'undefined' && navigator.onLine) {
          this.isOnline = true;
          this.debouncedProcessQueue(1500);
        }
      });

      window.addEventListener('focus', () => {
        if (typeof navigator !== 'undefined' && navigator.onLine) {
          this.isOnline = true;
          this.initRealtimeSubscription();
          this.debouncedProcessQueue(1500);
        }
      });
    }

    // Ao focar na janela ou voltar de segundo plano, processa fila pendente
    if (typeof document !== 'undefined' && document.addEventListener) {
      document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'visible' && ((typeof navigator !== 'undefined' && navigator.onLine) || this.isOnline)) {
          this.isOnline = true;
          this.initRealtimeSubscription();
          this.debouncedProcessQueue(1500);
        }
      });
    }

    // Escuta canal BroadcastChannel para atualizações em segundo plano vindas do Service Worker
    try {
      if (typeof BroadcastChannel !== 'undefined') {
        this.broadcastChannel = new BroadcastChannel('eldorado-sync-channel');
        this.broadcastChannel.onmessage = (event) => {
          if (!event.data) return;
          if (event.data.type === 'BACKGROUND_SYNC_COMPLETE') {
            console.log('[SyncEngine] Notificação de Background Sync recebida do Service Worker (zero re-download).');
            this.updateStatus(this.conflicts.length > 0 ? 'conflict' : 'synced');
          } else if (event.data.type === 'COTA_UPDATED') {
            const { raffleId, numbers, status, buyerName, reservedAt, paidAt } = event.data;
            if (window.appData && Array.isArray(window.appData.raffles) && Array.isArray(numbers)) {
              const r = window.appData.raffles.find(raf => String(raf.id) === String(raffleId));
              if (r && Array.isArray(r.numbers)) {
                numbers.forEach(num => {
                  const it = r.numbers.find(n => n.num === num);
                  if (it) {
                    it.status = status;
                    it.name = (status === 'available') ? '' : (buyerName || '');
                    it.reservedAt = reservedAt;
                    it.paidAt = paidAt;
                  }
                });
                if (typeof window.renderRaffleNumbersGrid === 'function') {
                  window.renderRaffleNumbersGrid();
                }
                if (typeof window.updateRaffleStats === 'function') {
                  window.updateRaffleStats();
                }
                if (typeof window.updateGlobalStats === 'function') {
                  window.updateGlobalStats();
                }
              }
            }
          } else if (event.data.type === 'COTA_BATCH_UPDATED') {
            const { raffleId, numbersList } = event.data;
            if (window.appData && Array.isArray(window.appData.raffles) && Array.isArray(numbersList)) {
              const r = window.appData.raffles.find(raf => String(raf.id) === String(raffleId));
              if (r && Array.isArray(r.numbers)) {
                numbersList.forEach(up => {
                  const it = r.numbers.find(n => n.num === up.num);
                  if (it) {
                    it.name = up.name;
                    it.status = up.status;
                    it.paidAt = up.paidAt;
                    it.reservedAt = up.reservedAt;
                  }
                });
                if (typeof window.renderRaffleNumbersGrid === 'function') {
                  window.renderRaffleNumbersGrid();
                }
                if (typeof window.updateRaffleStats === 'function') {
                  window.updateRaffleStats();
                }
                if (typeof window.updateGlobalStats === 'function') {
                  window.updateGlobalStats();
                }
              }
            }
          }
        };
      }
    } catch (e) {}

    // Escuta mensagens diretas do Service Worker (Mobile PWA)
    if (typeof navigator !== 'undefined' && navigator.serviceWorker) {
      navigator.serviceWorker.addEventListener('message', (event) => {
        if (event.data && event.data.type === 'BACKGROUND_SYNC_COMPLETE') {
          console.log('[SyncEngine] Notificação direta do Service Worker recebida (zero re-download).');
          this.updateStatus(this.conflicts.length > 0 ? 'conflict' : 'synced');
        }
      });
    }

    // Escuta gatilho de sincronização em segundo plano do Electron Desktop (System Tray)
    if (typeof window !== 'undefined' && window.electronAPI && typeof window.electronAPI.onTriggerBackgroundSync === 'function') {
      window.electronAPI.onTriggerBackgroundSync(() => {
        console.log('[SyncEngine] Sinal de sincronização em segundo plano recebido do Electron Desktop.');
        if (typeof navigator !== 'undefined' && navigator.onLine) this.isOnline = true;
        this.processQueue();
      });
    }

    // Auto-recuperação inicial de operações syncing abandonadas
    if (typeof window !== 'undefined' && window.localDB && typeof window.localDB.recoverAbandonedOperations === 'function') {
      window.localDB.recoverAbandonedOperations().catch(() => {});
    }

    // Processamento periódico gentil (heartbeat a cada 60s em primeiro plano; repouso total em background para poupar bateria)
    this.syncInterval = setInterval(() => {
      // Se a aba estiver em segundo plano ou tela desligada, não desperdiça bateria nem acorda a CPU
      if (typeof document !== 'undefined' && document.hidden) {
        return;
      }
      if (typeof navigator !== 'undefined' && navigator.onLine && !this.isOnline) {
        this.isOnline = true;
        this.initRealtimeSubscription();
      }
      if (typeof navigator !== 'undefined' && navigator.onLine) {
        this.isOnline = true;
      }
      if (this.isOnline && !this.isSyncing) {
        this.processQueue();
      }
    }, 300000);

    // Inicializa Realtime imediatamente se online
    if (this.isOnline) {
      setTimeout(() => this.initRealtimeSubscription(), 1000);
    }
  }

  initRealtimeSubscription() {
    if (!window.supabaseClient || !this.isOnline) return;

    // Se o canal já existe e está conectado (joined) ou conectando (joining), NÃO destrói nem recria!
    if (this.realtimeChannel && (this.realtimeChannel.state === 'joined' || this.realtimeChannel.state === 'joining')) {
      return;
    }

    if (this.realtimeChannel) {
      try {
        window.supabaseClient.removeChannel(this.realtimeChannel);
      } catch (e) {}
      this.realtimeChannel = null;
    }

    try {
      this.realtimeChannel = window.supabaseClient.channel('eldorado-sync-live')
        .on('postgres_changes', { event: '*', schema: 'public' }, (payload) => {
          console.log('[Realtime] Mudança remota recebida do Supabase:', payload.table, payload.eventType);
          if (this.isSyncing) return;
          this.handleRealtimePayload(payload);
        })
        .subscribe((status) => {
          console.log('[Realtime] Status do canal:', status);
        });
    } catch (e) {
      console.warn('[Realtime] Falha ao assinar Realtime:', e);
    }
  }

  _persistRealtimeAppData(orgId) {
    if (!window.appData || !orgId) return;
    if (window.localDB) window.localDB.saveFullAppData(window.appData, orgId).catch(() => {});
    try {
      const str = typeof window.serializeAppDataForLocalStorage === 'function'
        ? window.serializeAppDataForLocalStorage(window.appData)
        : JSON.stringify(window.appData);
      localStorage.setItem("ELDORADO_PESCA_STORE_DATA_" + orgId, str);
    } catch (e) {}
  }

  async handleRealtimePayload(payload) {
    const { table, eventType, new: newRec } = payload;
    if (!window.appData) return;

    const defaultOrgId = (typeof SUPABASE_CONFIG !== 'undefined' ? SUPABASE_CONFIG.DEFAULT_ORG_ID : null);
    const activeOrgId = (window.authManager && window.authManager.getOrganizationId()) || localStorage.getItem('ELDORADO_ACTIVE_ORG_ID') || defaultOrgId;
    const payloadOrgId = newRec?.organization_id || payload.old?.organization_id || null;
    if (payloadOrgId && activeOrgId && String(payloadOrgId) !== String(activeOrgId)) {
      return;
    }

    // Se for atualização pontual de cota da rifa
    if (table === 'raffle_numbers' && newRec) {
      const defaultOrgId = (typeof SUPABASE_CONFIG !== 'undefined' ? SUPABASE_CONFIG.DEFAULT_ORG_ID : null);
      const orgId = (window.authManager && window.authManager.getOrganizationId()) || localStorage.getItem('ELDORADO_ACTIVE_ORG_ID') || defaultOrgId;
      
      // Protege contra sobrescrita de alterações locais pendentes na Outbox
      if (window.localDB) {
        try {
          const pending = await window.localDB.getPendingOperations(orgId);
          const cotaNum = parseInt(newRec.num, 10);
          const isPending = pending.some(op => {
            const matchesRaffle = String(op.payload?.raffleId) === String(newRec.raffle_id);
            if (!matchesRaffle) return false;

            const isMatch = (op.type === 'SELL_NUMBERS' && Array.isArray(op.payload?.numbers) && op.payload.numbers.includes(cotaNum)) ||
                            (op.type === 'BATCH_SET_NUMBERS' && Array.isArray(op.payload?.numbersList) && op.payload.numbersList.some(n => n.num === cotaNum));
            if (!isMatch) return false;

            // Se o payload remoto recebido já coincide com o status solicitado na Outbox, não é conflito
            if (op.type === 'SELL_NUMBERS' && op.payload?.status === newRec.status) {
              return false;
            }
            if (op.type === 'BATCH_SET_NUMBERS') {
              const item = (op.payload.numbersList || []).find(n => n.num === cotaNum);
              if (item && item.status === newRec.status) return false;
            }

            // Descarta apenas se houver uma alteração local ainda em fila com status 'pending' divergente
            return op.status === 'pending';
          });
          if (isPending) {
            console.log('[Realtime] Ignorando payload remoto para cota pendente na Outbox:', cotaNum);
            return;
          }
        } catch (e) {}
      }

      const raffle = (window.appData.raffles || []).find(r => String(r.id) === String(newRec.raffle_id));
      if (raffle && Array.isArray(raffle.numbers)) {
        const numItem = raffle.numbers.find(n => n.num === parseInt(newRec.num, 10));
        if (numItem) {
          numItem.status = newRec.status;
          numItem.name = newRec.name || '';
          numItem.reservedAt = newRec.reserved_at;
          numItem.paidAt = newRec.paid_at;
          if (typeof window.renderRaffleNumbersGrid === 'function') {
            window.renderRaffleNumbersGrid();
          }
          if (typeof window.updateRaffleStats === 'function') {
            window.updateRaffleStats();
          }
          if (typeof window.updateGlobalStats === 'function') {
            window.updateGlobalStats();
          }
          if (window.localDB) {
            window.localDB.saveFullAppData(window.appData, orgId).catch(() => {});
          }
          try {
            localStorage.setItem("ELDORADO_PESCA_STORE_DATA_" + orgId, JSON.stringify(window.appData));
          } catch (e) {}
          return;
        }
      }
    }

    // Se for atualização da tabela de configurações (ex: boletos de contas a pagar)
    if (table === 'settings' && newRec && newRec.key === 'boletos') {
      const defaultOrgId = (typeof SUPABASE_CONFIG !== 'undefined' ? SUPABASE_CONFIG.DEFAULT_ORG_ID : null);
      const orgId = (window.authManager && window.authManager.getOrganizationId()) || localStorage.getItem('ELDORADO_ACTIVE_ORG_ID') || defaultOrgId;
      try {
        let parsed = newRec.value;
        if (typeof parsed === 'string') {
          try { parsed = JSON.parse(parsed); } catch (e) {}
        }
        if (Array.isArray(parsed)) {
          const localImages = new Map();
          (window.appData.boletos || []).forEach(b => {
            if (b && b.id && b.imageUrl) localImages.set(String(b.id), b.imageUrl);
          });
          parsed.forEach(b => {
            if (b && b.id && !b.imageUrl && localImages.has(String(b.id))) {
              b.imageUrl = localImages.get(String(b.id));
            }
          });
          if (!window.appData.settings) window.appData.settings = {};
          window.appData.settings.boletos = parsed;
          window.appData.boletos = parsed;
          if (window.localDB) {
            window.localDB.saveFullAppData(window.appData, orgId).catch(() => {});
          }
          try {
            const str = typeof window.serializeAppDataForLocalStorage === 'function'
              ? window.serializeAppDataForLocalStorage(window.appData)
              : JSON.stringify(window.appData);
            localStorage.setItem("ELDORADO_PESCA_STORE_DATA_" + orgId, str);
          } catch (e) {}
          if (typeof window.renderBoletosView === 'function') {
            window.renderBoletosView();
          }
          console.log('[Realtime] Boletos atualizados instantaneamente da nuvem:', parsed.length);
          return;
        }
      } catch (err) {
        console.warn('[Realtime] Erro ao aplicar boletos do Realtime:', err);
      }
    }

    // Se for atualização da tabela de configurações para o Instagram
    if (table === 'settings' && newRec && newRec.key === 'instagramPosts') {
      const defaultOrgId = (typeof SUPABASE_CONFIG !== 'undefined' ? SUPABASE_CONFIG.DEFAULT_ORG_ID : null);
      const orgId = (window.authManager && window.authManager.getOrganizationId()) || localStorage.getItem('ELDORADO_ACTIVE_ORG_ID') || defaultOrgId;
      try {
        const hydrated = (typeof window.hydrateInstagramPosts === 'function')
          ? window.hydrateInstagramPosts(newRec.value)
          : (() => {
              let p = newRec.value;
              if (typeof p === 'string') { try { p = JSON.parse(p); } catch (e) {} }
              return Array.isArray(p) ? p : null;
            })();
        if (Array.isArray(hydrated)) {
          if (!window.appData.settings) window.appData.settings = {};
          window.appData.settings.instagramPosts = hydrated;
          window.appData.instagramPosts = hydrated;
          if (window.localDB) {
            window.localDB.saveFullAppData(window.appData, orgId).catch(() => {});
          }
          try {
            const str = typeof window.serializeAppDataForLocalStorage === 'function'
              ? window.serializeAppDataForLocalStorage(window.appData)
              : JSON.stringify(window.appData);
            localStorage.setItem("ELDORADO_PESCA_STORE_DATA_" + orgId, str);
          } catch (e) {}
          if (typeof window.renderInstagramView === 'function') {
            window.renderInstagramView();
          }
          console.log('[Realtime] Instagram posts atualizados instantaneamente da nuvem:', hydrated.length);
          return;
        }
      } catch (err) {
        console.warn('[Realtime] Erro ao aplicar instagramPosts do Realtime:', err);
      }
    }

    // Se for alteração na tabela de Rifas / Ações
    if (table === 'raffles') {
      const defaultOrgId = (typeof SUPABASE_CONFIG !== 'undefined' ? SUPABASE_CONFIG.DEFAULT_ORG_ID : null);
      const orgId = (window.authManager && window.authManager.getOrganizationId()) || localStorage.getItem('ELDORADO_ACTIVE_ORG_ID') || defaultOrgId;
      if (!window.appData.raffles) window.appData.raffles = [];
      const targetId = String(payload.old?.id || newRec?.id || '');

      if (eventType === 'DELETE') {
        window.appData.raffles = window.appData.raffles.filter(r => String(r.id) !== targetId);
      } else if (newRec) {
        const existingIdx = window.appData.raffles.findIndex(r => String(r.id) === targetId);
        if (existingIdx >= 0) {
          const oldRaffle = window.appData.raffles[existingIdx];
          window.appData.raffles[existingIdx] = {
            ...oldRaffle,
            number: newRec.number || oldRaffle.number,
            title: newRec.title || oldRaffle.title,
            subtitle: newRec.subtitle || oldRaffle.subtitle,
            pricePerNumber: parseFloat(newRec.price_per_number) || oldRaffle.pricePerNumber,
            totalNumbers: newRec.total_numbers || oldRaffle.totalNumbers,
            status: newRec.status || oldRaffle.status,
            rules: newRec.rules !== undefined ? newRec.rules : oldRaffle.rules,
            numbers: oldRaffle.numbers || []
          };
        } else {
          // Nova rifa adicionada remotamente
          const total = newRec.total_numbers || 60;
          const nums = [];
          for (let i = 1; i <= total; i++) {
            nums.push({ num: i, name: '', status: 'available', reservedAt: null, paidAt: null });
          }
          window.appData.raffles.unshift({
            id: newRec.id,
            number: newRec.number,
            title: newRec.title,
            subtitle: newRec.subtitle,
            pricePerNumber: parseFloat(newRec.price_per_number) || 25,
            totalNumbers: total,
            status: newRec.status || 'active',
            rules: newRec.rules || '',
            prizes: [],
            numbers: nums
          });
        }
      }

      this._persistRealtimeAppData(orgId);
      if (typeof window.renderAll === 'function') window.renderAll();
      if (typeof window.updateAdminRafflesProfitCard === 'function') window.updateAdminRafflesProfitCard(true);
      return;
    }

    // Se for Vales & Prêmios (vales_prizes)
    if (table === 'vales_prizes') {
      const defaultOrgId = (typeof SUPABASE_CONFIG !== 'undefined' ? SUPABASE_CONFIG.DEFAULT_ORG_ID : null);
      const orgId = (window.authManager && window.authManager.getOrganizationId()) || localStorage.getItem('ELDORADO_ACTIVE_ORG_ID') || defaultOrgId;
      if (!window.appData.valesAndPrizes) window.appData.valesAndPrizes = [];
      const targetId = String(payload.old?.id || newRec?.id || '');

      // Protege contra sobrescrita/ressurreição de registros com alteração local pendente na Outbox
      if (window.localDB && targetId) {
        try {
          const pending = await window.localDB.getPendingOperations(orgId);
          const hasPendingValeOp = (pending || []).some(op =>
            op &&
            (op.type === 'CREATE_VALE' || op.type === 'UPDATE_VALE' || op.type === 'DELETE_VALE') &&
            String(op.payload?.id || op.recordId || '') === targetId
          );
          if (hasPendingValeOp) {
            console.log('[Realtime] Ignorando payload remoto de vales_prizes com operação pendente na Outbox:', targetId);
            return;
          }
        } catch (e) {}
      }

      if (eventType === 'DELETE') {
        window.appData.valesAndPrizes = window.appData.valesAndPrizes.filter(v => String(v.id) !== targetId);
      } else if (newRec) {
        const item = {
          id: newRec.id,
          customerName: newRec.customer_name,
          customerPhone: newRec.customer_phone,
          type: newRec.type,
          raffleRef: newRec.raffle_ref,
          dateWon: newRec.date_won,
          initialAmount: parseFloat(newRec.initial_amount) || 0,
          currentBalance: parseFloat(newRec.current_balance) || 0,
          description: newRec.description,
          status: newRec.status,
          deliveredAt: newRec.delivered_at,
          notes: newRec.notes,
          exchangedItem: newRec.exchanged_item,
          differencePaid: parseFloat(newRec.difference_paid) || 0,
          exchangeNotes: newRec.exchange_notes,
          exchangedAt: newRec.exchanged_at,
          transactions: []
        };
        const idx = window.appData.valesAndPrizes.findIndex(v => String(v.id) === targetId);
        if (idx >= 0) {
          item.transactions = window.appData.valesAndPrizes[idx].transactions || [];
          window.appData.valesAndPrizes[idx] = item;
        } else {
          window.appData.valesAndPrizes.unshift(item);
        }
      }
      this._persistRealtimeAppData(orgId);
      if (typeof window.renderValesView === 'function') window.renderValesView();
      if (typeof window.updateGlobalStats === 'function') window.updateGlobalStats();
      return;
    }

    // Se for Agendamentos de Pesca (fishing_bookings)
    if (table === 'fishing_bookings') {
      const defaultOrgId = (typeof SUPABASE_CONFIG !== 'undefined' ? SUPABASE_CONFIG.DEFAULT_ORG_ID : null);
      const orgId = (window.authManager && window.authManager.getOrganizationId()) || localStorage.getItem('ELDORADO_ACTIVE_ORG_ID') || defaultOrgId;
      if (!window.appData.fishingBookings) window.appData.fishingBookings = [];
      const targetId = String(payload.old?.id || newRec?.id || '');

      if (eventType === 'DELETE') {
        window.appData.fishingBookings = window.appData.fishingBookings.filter(f => String(f.id) !== targetId);
      } else if (newRec) {
        const item = {
          id: newRec.id,
          clientName: newRec.client_name,
          clientPhone: newRec.client_phone,
          bookingType: newRec.booking_type,
          raffleRef: newRec.raffle_ref,
          prizeId: newRec.prize_id,
          startDate: newRec.start_date,
          endDate: newRec.end_date,
          dates: newRec.dates,
          totalDays: newRec.total_days,
          raffleDays: newRec.raffle_days,
          extraDays: newRec.extra_days,
          packageName: newRec.package_name,
          structureType: newRec.structure_type,
          fishermenCount: newRec.fishermen_count,
          boatsCount: newRec.boats_count,
          kayaksCount: newRec.kayaks_count,
          customStructure: newRec.custom_structure,
          totalAmount: parseFloat(newRec.total_amount) || 0,
          depositAmount: parseFloat(newRec.deposit_amount) || 0,
          remainingAmount: parseFloat(newRec.remaining_amount) || 0,
          paymentStatus: newRec.payment_status,
          paymentMethod: newRec.payment_method,
          notes: newRec.notes,
          guideName: newRec.guide_name,
          status: newRec.status,
          createdAt: newRec.created_at
        };
        const idx = window.appData.fishingBookings.findIndex(f => String(f.id) === targetId);
        if (idx >= 0) window.appData.fishingBookings[idx] = item;
        else window.appData.fishingBookings.unshift(item);
      }
      this._persistRealtimeAppData(orgId);
      if (typeof window.renderFishingAgendaView === 'function') window.renderFishingAgendaView();
      else if (typeof window.renderFishingView === 'function') window.renderFishingView();
      if (typeof window.updateGlobalStats === 'function') window.updateGlobalStats();
      return;
    }

    // Se for Locações do Rancho (rancho_bookings)
    if (table === 'rancho_bookings') {
      const defaultOrgId = (typeof SUPABASE_CONFIG !== 'undefined' ? SUPABASE_CONFIG.DEFAULT_ORG_ID : null);
      const orgId = (window.authManager && window.authManager.getOrganizationId()) || localStorage.getItem('ELDORADO_ACTIVE_ORG_ID') || defaultOrgId;
      if (!window.appData.ranchoBookings) window.appData.ranchoBookings = [];
      const targetId = String(payload.old?.id || newRec?.id || '');

      if (eventType === 'DELETE') {
        window.appData.ranchoBookings = window.appData.ranchoBookings.filter(r => String(r.id) !== targetId);
      } else if (newRec) {
        const item = {
          id: newRec.id,
          clientName: newRec.client_name,
          clientPhone: newRec.client_phone,
          checkInDate: newRec.check_in_date,
          checkOutDate: newRec.check_out_date,
          totalDays: newRec.total_days,
          guestsCount: newRec.guests_count,
          totalAmount: parseFloat(newRec.total_amount) || 0,
          depositAmount: parseFloat(newRec.deposit_amount) || 0,
          remainingAmount: parseFloat(newRec.remaining_amount) || 0,
          paymentStatus: newRec.payment_status,
          paymentMethod: newRec.payment_method,
          notes: newRec.notes,
          status: newRec.status,
          createdAt: newRec.created_at
        };
        const idx = window.appData.ranchoBookings.findIndex(r => String(r.id) === targetId);
        if (idx >= 0) window.appData.ranchoBookings[idx] = item;
        else window.appData.ranchoBookings.unshift(item);
      }
      this._persistRealtimeAppData(orgId);
      if (typeof window.renderRanchoView === 'function') window.renderRanchoView();
      return;
    }

    // Se for Ponto do Eduardo (eduardo_work_days)
    if (table === 'eduardo_work_days') {
      const defaultOrgId = (typeof SUPABASE_CONFIG !== 'undefined' ? SUPABASE_CONFIG.DEFAULT_ORG_ID : null);
      const orgId = (window.authManager && window.authManager.getOrganizationId()) || localStorage.getItem('ELDORADO_ACTIVE_ORG_ID') || defaultOrgId;
      if (!window.appData.eduardoWorkDays) window.appData.eduardoWorkDays = [];
      const targetDate = payload.old?.date || newRec?.date;

      if (eventType === 'DELETE') {
        window.appData.eduardoWorkDays = window.appData.eduardoWorkDays.filter(d => d.date !== targetDate);
      } else if (newRec) {
        const item = {
          date: newRec.date,
          type: newRec.type,
          hoursWeight: parseFloat(newRec.hours_weight) || 1.0,
          amountDue: parseFloat(newRec.amount_due) || 0,
          notes: newRec.notes
        };
        const idx = window.appData.eduardoWorkDays.findIndex(d => d.date === targetDate);
        if (idx >= 0) window.appData.eduardoWorkDays[idx] = item;
        else window.appData.eduardoWorkDays.push(item);
      }
      this._persistRealtimeAppData(orgId);
      if (typeof window.renderEduardoView === 'function') window.renderEduardoView();
      else if (typeof window.renderEduardoPontos === 'function') window.renderEduardoPontos();
      return;
    }

    // Se for outra chave da tabela settings
    if (table === 'settings' && newRec && newRec.key) {
      if (!window.appData.settings) window.appData.settings = {};
      try {
        window.appData.settings[newRec.key] = JSON.parse(newRec.value);
      } catch (e) {
        window.appData.settings[newRec.key] = newRec.value;
      }
      const defaultOrgId = (typeof SUPABASE_CONFIG !== 'undefined' ? SUPABASE_CONFIG.DEFAULT_ORG_ID : null);
      const orgId = (window.authManager && window.authManager.getOrganizationId()) || localStorage.getItem('ELDORADO_ACTIVE_ORG_ID') || defaultOrgId;
      this._persistRealtimeAppData(orgId);
      return;
    }

    // Para alterações raras desconhecidas, agenda recarga remota debounced suave (mínimo 5s)
    this.scheduleDebouncedRemoteRefresh(5000);
  }

  scheduleDebouncedRemoteRefresh(delayMs = 3000) {
    if (this._refreshTimer) clearTimeout(this._refreshTimer);
    this._refreshTimer = setTimeout(async () => {
      const defaultOrgId = (typeof SUPABASE_CONFIG !== 'undefined' ? SUPABASE_CONFIG.DEFAULT_ORG_ID : null);
      const orgId = (window.authManager && window.authManager.getOrganizationId()) || localStorage.getItem('ELDORADO_ACTIVE_ORG_ID') || defaultOrgId;
      if (!orgId || !this.isOnline || this.isSyncing) return;

      // Throttle de 3 minutos anti-egress
      if (this._lastRemoteFetch && (Date.now() - this._lastRemoteFetch < 180000)) {
        return;
      }

      const remoteData = await this.fetchRemoteData(orgId);
      if (remoteData && typeof window.mergeRemoteData === 'function') {
        await window.mergeRemoteData(remoteData);
      }
      if (typeof window.updateAdminRafflesProfitCard === 'function') {
        window.updateAdminRafflesProfitCard(true);
      }
    }, delayMs);
  }

  updateStatus(newStatus) {
    this.status = newStatus;
    this.notifyStatusChange();
  }

  onStatusChange(callback) {
    if (typeof callback === 'function') {
      this.listeners.push(callback);
    }
  }

  notifyStatusChange() {
    this.listeners.forEach(cb => {
      try { cb(this.status, this.conflicts); } catch (e) { console.error(e); }
    });
    if (typeof window !== 'undefined' && window.electronAPI && typeof window.electronAPI.notifySyncStatus === 'function') {
      try { window.electronAPI.notifySyncStatus(this.status); } catch (e) {}
    }
  }

  // Busca todas as linhas de uma tabela do Supabase paginando dinamicamente
  // (evita corte silencioso por .limit(), por db-max-rows < pageSize do PostgREST ou por excesso de páginas)
  async fetchAllRows(buildQuery, pageSize = 1000, maxPages = 50) {
    const allRows = [];
    let reachedEnd = false;
    for (let page = 0; page < maxPages; page++) {
      const from = allRows.length;
      const to = from + pageSize - 1;
      const { data, error, count } = await buildQuery().range(from, to);
      if (error) {
        return { data: null, error };
      }
      if (!Array.isArray(data) || data.length === 0) {
        reachedEnd = true;
        break;
      }
      allRows.push(...data);
      if (typeof count === 'number' && Number.isFinite(count)) {
        if (allRows.length >= count) {
          reachedEnd = true;
          break;
        }
      } else if (data.length < pageSize) {
        reachedEnd = true;
        break;
      }
    }
    if (!reachedEnd) {
      return { data: null, error: new Error(`Pagination limit exceeded (${maxPages} pages, ${allRows.length} rows fetched)`) };
    }
    return { data: allRows, error: null };
  }

  // --- BUSCAR DADOS COMPLETOS DO SUPABASE PARA O TENANT (OTIMIZADO ANTI-EGRESS SEM PERDA DE REGISTROS) ---
  async fetchRemoteData(orgId, force = false) {
    if (!window.supabaseClient || !this.isOnline || !orgId) return null;

    const now = Date.now();
    if (!force && this._lastRemoteFetch && (now - this._lastRemoteFetch < 180000)) {
      console.log('[SyncEngine] fetchRemoteData ignorado (cooldown anti-egress de 3 min ativo).');
      return null;
    }

    try {
      const [
        { data: settingsData, error: sErr },
        { data: rafflesData, error: rErr },
        { data: rafflePrizesData, error: rpErr },
        { data: valesData, error: vErr },
        { data: valeTxData, error: vtErr },
        { data: fishingData, error: fErr },
        { data: ranchoData, error: raErr },
        { data: eduardoData, error: eErr }
      ] = await Promise.all([
        window.supabaseClient.from('settings').select('key, value').eq('organization_id', orgId).not('key', 'in', '("instagramPosts","boletos")'),
        this.fetchAllRows(() => window.supabaseClient.from('raffles').select('*', { count: 'exact' }).eq('organization_id', orgId).order('created_at', { ascending: false }).order('id', { ascending: false })),
        this.fetchAllRows(() => window.supabaseClient.from('raffle_prizes').select('*', { count: 'exact' }).eq('organization_id', orgId).order('position', { ascending: true }).order('id', { ascending: true })),
        this.fetchAllRows(() => window.supabaseClient.from('vales_prizes').select('*', { count: 'exact' }).eq('organization_id', orgId).order('created_at', { ascending: false }).order('id', { ascending: false })),
        this.fetchAllRows(() => window.supabaseClient.from('vale_transactions').select('*', { count: 'exact' }).eq('organization_id', orgId).order('date', { ascending: false }).order('id', { ascending: false })),
        this.fetchAllRows(() => window.supabaseClient.from('fishing_bookings').select('*', { count: 'exact' }).eq('organization_id', orgId).order('start_date', { ascending: false }).order('id', { ascending: false })),
        this.fetchAllRows(() => window.supabaseClient.from('rancho_bookings').select('*', { count: 'exact' }).eq('organization_id', orgId).order('check_in_date', { ascending: false }).order('id', { ascending: false })),
        this.fetchAllRows(() => window.supabaseClient.from('eduardo_work_days').select('*', { count: 'exact' }).eq('organization_id', orgId).order('date', { ascending: false }))
      ]);

      // OTIMIZAÇÃO CRÍTICA: Puxa cotas APENAS das rifas ativas (em vez de cotas históricas de rifas encerradas),
      // mas paginando caso o total de cotas ativas ultrapasse 1000 linhas
      const activeRaffles = (rafflesData || []).filter(r => r.status === 'active' || !r.status);
      const activeRaffleIds = activeRaffles.map(r => r.id);

      let raffleNumbersData = [];
      let rnErr = null;
      if (!rErr && activeRaffleIds.length > 0) {
        const { data: rnums, error: rnError } = await this.fetchAllRows(() =>
          window.supabaseClient
            .from('raffle_numbers')
            .select('*', { count: 'exact' })
            .eq('organization_id', orgId)
            .in('raffle_id', activeRaffleIds)
            .order('raffle_id', { ascending: true })
            .order('num', { ascending: true })
        );
        raffleNumbersData = rnums || [];
        rnErr = rnError;
      }

      const hasAnyError = !!(sErr || rErr || rpErr || rnErr || vErr || vtErr || fErr || raErr || eErr);
      if (hasAnyError) {
        console.warn('[SyncEngine] Erro parcial no fetchRemoteData:', { sErr, rErr, rpErr, rnErr, vErr, vtErr, fErr, raErr, eErr });
      } else {
        this._lastRemoteFetch = Date.now();
      }

      // Monta objeto settings
      const settings = {};
      (settingsData || []).forEach(s => {
        try { settings[s.key] = JSON.parse(s.value); } catch (e) { settings[s.key] = s.value; }
      });

      // Reconstrói as rifas com seus números e prêmios aninhados
      const raffles = (rafflesData || []).map(r => {
        // Se a rifa já for concluída e temos seus números em memória ou localDB, preservamos os números dela!
        const existingRaffle = (window.appData && Array.isArray(window.appData.raffles))
          ? window.appData.raffles.find(ex => String(ex.id) === String(r.id))
          : null;

        if (r.status === 'completed' && existingRaffle && Array.isArray(existingRaffle.numbers) && existingRaffle.numbers.length > 0) {
          const prizesForThisRaffle = (rafflePrizesData || []).filter(p => String(p.raffle_id) === String(r.id));
          const mergedCompleted = {
            ...existingRaffle,
            id: r.id,
            number: r.number,
            title: r.title,
            subtitle: r.subtitle,
            pricePerNumber: parseFloat(r.price_per_number) || existingRaffle.pricePerNumber || 25,
            totalNumbers: r.total_numbers || existingRaffle.totalNumbers || 60,
            reservationTimeoutHours: r.reservation_timeout_hours || existingRaffle.reservationTimeoutHours || 24,
            pixKey: r.pix_key !== undefined ? r.pix_key : existingRaffle.pixKey,
            pixOwner: r.pix_owner !== undefined ? r.pix_owner : existingRaffle.pixOwner,
            shippingNote: r.shipping_note !== undefined ? r.shipping_note : existingRaffle.shippingNote,
            liveDrawNote: r.live_draw_note !== undefined ? r.live_draw_note : existingRaffle.liveDrawNote,
            privateContact: r.private_contact !== undefined ? r.private_contact : existingRaffle.privateContact,
            rules: r.rules !== undefined ? r.rules : existingRaffle.rules,
            status: r.status,
            createdAt: r.created_at || existingRaffle.createdAt,
            prizes: prizesForThisRaffle.length > 0 ? prizesForThisRaffle.map(p => ({ 
              position: p.position,
              description: p.description,
              winnerNumber: p.winner_number,
              winnerName: p.winner_name
            })) : (existingRaffle.prizes || []),
            numbers: existingRaffle.numbers
          };
          return (typeof normalizeRaffle === 'function') ? normalizeRaffle(mergedCompleted) : mergedCompleted;
        }

        const numberMap = new Map();
        (raffleNumbersData || []).forEach(n => {
          if (String(n.raffle_id) === String(r.id)) {
            numberMap.set(parseInt(n.num, 10), n);
          }
        });
        const prizesForThisRaffle = (rafflePrizesData || []).filter(p => String(p.raffle_id) === String(r.id));

        let numbersArray = [];
        const total = r.total_numbers || 60;
        for (let i = 1; i <= total; i++) {
          const found = numberMap.get(i);
          numbersArray.push(found ? {
            num: found.num,
            name: found.name || '',
            status: found.status || 'available',
            reservedAt: found.reserved_at,
            paidAt: found.paid_at
          } : {
            num: i,
            name: '',
            status: 'available',
            reservedAt: null,
            paidAt: null
          });
        }

        const rawRaffle = {
          id: r.id,
          number: r.number,
          title: r.title,
          subtitle: r.subtitle,
          pricePerNumber: parseFloat(r.price_per_number) || 25,
          totalNumbers: total,
          reservationTimeoutHours: r.reservation_timeout_hours || 24,
          pixKey: r.pix_key,
          pixOwner: r.pix_owner,
          shippingNote: r.shipping_note,
          liveDrawNote: r.live_draw_note,
          privateContact: r.private_contact,
          rules: r.rules,
          status: r.status,
          createdAt: r.created_at,
          prizes: prizesForThisRaffle.map(p => ({
            position: p.position,
            description: p.description,
            winnerNumber: p.winner_number,
            winnerName: p.winner_name
          })),
          numbers: numbersArray
        };

        return (typeof normalizeRaffle === 'function') ? normalizeRaffle(rawRaffle) : rawRaffle;
      });

      // Vales & Prêmios com suas transações (preserva transações locais caso somente vale_transactions falhe)
      const localTxByValeId = new Map();
      if (vtErr && typeof window !== 'undefined' && window.appData && Array.isArray(window.appData.valesAndPrizes)) {
        window.appData.valesAndPrizes.forEach(v => {
          if (v && v.id && Array.isArray(v.transactions)) {
            localTxByValeId.set(String(v.id), v.transactions);
          }
        });
      }

      const valesAndPrizes = (valesData || []).map(v => {
        const txs = vtErr
          ? (localTxByValeId.get(String(v.id)) || [])
          : (valeTxData || []).filter(t => t.vale_id === v.id).map(t => ({
              id: t.id,
              date: t.date,
              item: t.item,
              amount: parseFloat(t.amount) || 0,
              remainingBalance: parseFloat(t.remaining_balance) || 0,
              registeredBy: t.registered_by
            }));

        return {
          id: v.id,
          customerName: v.customer_name,
          customerPhone: v.customer_phone,
          type: v.type,
          raffleRef: v.raffle_ref,
          dateWon: v.date_won,
          initialAmount: parseFloat(v.initial_amount) || 0,
          currentBalance: parseFloat(v.current_balance) || 0,
          description: v.description,
          status: v.status,
          deliveredAt: v.delivered_at,
          notes: v.notes,
          exchangedItem: v.exchanged_item,
          differencePaid: parseFloat(v.difference_paid) || 0,
          exchangeNotes: v.exchange_notes,
          exchangedAt: v.exchanged_at,
          transactions: txs
        };
      });

      // Fishing Bookings
      const fishingBookings = (fishingData || []).map(f => ({
        id: f.id,
        clientName: f.client_name,
        clientPhone: f.client_phone,
        bookingType: f.booking_type,
        raffleRef: f.raffle_ref,
        prizeId: f.prize_id,
        startDate: f.start_date,
        endDate: f.end_date,
        dates: f.dates,
        totalDays: f.total_days,
        raffleDays: f.raffle_days,
        extraDays: f.extra_days,
        packageName: f.package_name,
        structureType: f.structure_type,
        fishermenCount: f.fishermen_count,
        boatsCount: f.boats_count,
        kayaksCount: f.kayaks_count,
        customStructure: f.custom_structure,
        totalAmount: parseFloat(f.total_amount) || 0,
        depositAmount: parseFloat(f.deposit_amount) || 0,
        remainingAmount: parseFloat(f.remaining_amount) || 0,
        paymentStatus: f.payment_status,
        paymentMethod: f.payment_method,
        notes: f.notes,
        guideName: f.guide_name,
        status: f.status,
        createdAt: f.created_at
      }));

      // Rancho Bookings
      const ranchoBookings = (ranchoData || []).map(r => ({
        id: r.id,
        clientName: r.client_name,
        clientPhone: r.client_phone,
        checkInDate: r.check_in_date,
        checkOutDate: r.check_out_date,
        totalDays: r.total_days,
        guestsCount: r.guests_count,
        totalAmount: parseFloat(r.total_amount) || 0,
        depositAmount: parseFloat(r.deposit_amount) || 0,
        remainingAmount: parseFloat(r.remaining_amount) || 0,
        paymentStatus: r.payment_status,
        paymentMethod: r.payment_method,
        notes: r.notes,
        status: r.status,
        createdAt: r.created_at
      }));

      // Eduardo Work Days
      const eduardoWorkDays = (eduardoData || []).map(d => ({
        date: d.date,
        type: d.type,
        hoursWeight: parseFloat(d.hours_weight) || 1.0,
        amountDue: parseFloat(d.amount_due) || 0,
        notes: d.notes
      }));

      const result = {
        settings: (!sErr && Object.keys(settings).length > 0) ? settings : undefined,
        raffles: (!rErr && !rpErr && !rnErr) ? raffles : undefined,
        valesAndPrizes: !vErr ? valesAndPrizes : undefined,
        fishingBookings: !fErr ? fishingBookings : undefined,
        ranchoBookings: !raErr ? ranchoBookings : undefined,
        eduardoWorkDays: !eErr ? eduardoWorkDays : undefined
      };

      const hasAnyData = Object.values(result).some(v => v !== undefined);
      return hasAnyData ? result : null;
    } catch (err) {
      console.warn('[SyncEngine] Erro ao buscar dados do Supabase:', err);
      return null;
    }
  }

  // --- PROCESSAR FILA OUTBOX ---
  async processQueue() {
    if (typeof navigator !== 'undefined' && navigator.onLine) {
      this.isOnline = true;
    }

    // Se já estiver em processamento, marca necessidade de novo ciclo e aguarda promessa ativa
    if (this.isSyncing) {
      this._needsRecheck = true;
      return this._activeQueuePromise || Promise.resolve();
    }

    if (!this.isOnline || !window.supabaseClient) {
      return Promise.resolve();
    }

    this._activeQueuePromise = (async () => {
      this.isSyncing = true;
      const orgId = (window.authManager && window.authManager.getOrganizationId()) || localStorage.getItem('ELDORADO_ACTIVE_ORG_ID');

      if (!orgId) {
        this.isSyncing = false;
        return;
      }

      try {
        const pendingOps = await window.localDB.getPendingOperations(orgId);

        if (pendingOps.length === 0) {
          this.updateStatus(this.conflicts.length > 0 ? 'conflict' : 'synced');
          return;
        }

        this.updateStatus('syncing');

        for (const op of pendingOps) {
          // Se a operação já está marcada como conflito não resolvido, pula para o próximo item
          if (op.status === 'conflict') {
            continue;
          }

          // Backoff exponencial para retentativas de falha
          if (op.retryCount > 0 && op.lastAttempt) {
            const delay = Math.min(1000 * Math.pow(2, Math.min(op.retryCount, 6)), 60000);
            if (Date.now() - op.lastAttempt < delay) {
              continue;
            }
          }

          try {
            await window.localDB.updateOperationStatus(op.id, 'syncing');
            op.lastAttempt = Date.now();

            const result = await this.executeOperation(op);

            if (result === true || (result && result.success)) {
              await window.localDB.removeOperation(op.id);
            } else if (result && result.conflict) {
              console.warn('[SyncEngine] Conflito resolvido com dados do servidor:', result);
              await window.localDB.removeOperation(op.id);
            }
          } catch (err) {
            console.error(`[SyncEngine] Falha ao sincronizar operação ${op.id} (${op.type}):`, err);
            await window.localDB.updateOperationStatus(op.id, 'failed', err.message || 'Erro de rede');
          }
        }

        if (typeof navigator !== 'undefined' && !navigator.onLine) {
          this.isOnline = false;
          this.updateStatus('offline');
        } else {
          this.updateStatus('synced');
        }
      } finally {
        this.isSyncing = false;
        this._activeQueuePromise = null;
        if (this._needsRecheck) {
          this._needsRecheck = false;
          setTimeout(() => this.processQueue(), 250);
        }
      }
    })();

    return this._activeQueuePromise;
  }

  async executeOperation(op) {
    const orgId = op.orgId || (window.authManager && window.authManager.getOrganizationId()) || localStorage.getItem('ELDORADO_ACTIVE_ORG_ID');
    if (!orgId) {
      throw new Error(`[SyncEngine] Operação ${op.id} (${op.type}) bloqueada: ausência de organization_id.`);
    }

    switch (op.type) {
      // 1. Venda / Atualização de Cotas (Upsert Atômico Direto na Tabela raffle_numbers do Supabase)
      case 'SELL_NUMBERS': {
        const { raffleId, numbers, status, buyerName, reservedAt, paidAt } = op.payload;
        if (!Array.isArray(numbers) || numbers.length === 0) return true;

        const nowIso = new Date().toISOString();
        const rows = numbers.map(num => ({
          organization_id: orgId,
          raffle_id: raffleId,
          num: parseInt(num, 10) || num,
          name: (status === 'available') ? '' : (buyerName || ''),
          status: status,
          reserved_at: (status === 'reserved') ? (reservedAt || nowIso) : (status === 'paid' ? (reservedAt || paidAt || nowIso) : null),
          paid_at: (status === 'paid') ? (paidAt || nowIso) : null
        }));

        const { error } = await window.supabaseClient
          .from('raffle_numbers')
          .upsert(rows, { onConflict: 'organization_id,raffle_id,num' });

        if (error) {
          console.warn('[SyncEngine] Falha no upsert direto de raffle_numbers, tentando fallback RPC:', error);
          const { error: rpcErr } = await window.supabaseClient.rpc('sell_raffle_numbers_atomic', {
            p_org_id: orgId,
            p_raffle_id: raffleId,
            p_numbers: numbers.map(n => parseInt(n, 10) || n),
            p_status: status,
            p_buyer_name: (status === 'available') ? '' : (buyerName || ''),
            p_reserved_at: (status === 'available') ? null : (reservedAt || null),
            p_paid_at: (status === 'available') ? null : (paidAt || null),
            p_allow_override: true
          });
          if (rpcErr) throw error;
        }

        return true;
      }

      // 2. Venda / Atualização de Cotas em Lote (ex: Importação do WhatsApp)
      case 'BATCH_SET_NUMBERS': {
        const { raffleId, numbersList } = op.payload; // array de { num, name, status, reservedAt, paidAt }
        if (!Array.isArray(numbersList) || numbersList.length === 0) return true;

        const rows = numbersList.map(n => ({
          organization_id: orgId,
          raffle_id: raffleId,
          num: parseInt(n.num, 10) || n.num,
          name: (n.status === 'available') ? '' : (n.name || ''),
          status: n.status || 'available',
          reserved_at: (n.status === 'available') ? null : (n.reservedAt || (n.status === 'reserved' ? new Date().toISOString() : null)),
          paid_at: (n.status === 'paid') ? (n.paidAt || new Date().toISOString()) : null
        }));

        const { error } = await window.supabaseClient
          .from('raffle_numbers')
          .upsert(rows, { onConflict: 'organization_id,raffle_id,num' });

        if (error) throw error;
        return true;
      }

      // 3. Criar ou Atualizar Rifa
      case 'CREATE_RAFFLE':
      case 'UPDATE_RAFFLE': {
        const r = typeof normalizeRaffle === 'function' ? normalizeRaffle(op.payload) : op.payload;
        const isCreate = (op.type === 'CREATE_RAFFLE');
        const row = {
          id: r.id,
          organization_id: orgId
        };
        if (r.number !== undefined || isCreate) row.number = String(r.number || '');
        if (r.title !== undefined || isCreate) row.title = r.title || 'Ação Eldorado Pesca';
        if (r.subtitle !== undefined || isCreate) row.subtitle = r.subtitle || '';
        if (r.pricePerNumber !== undefined || isCreate) row.price_per_number = parseFloat(r.pricePerNumber) || 0;
        if (r.totalNumbers !== undefined || isCreate) row.total_numbers = parseInt(r.totalNumbers, 10) || 60;
        if (r.reservationTimeoutHours !== undefined || isCreate) row.reservation_timeout_hours = parseInt(r.reservationTimeoutHours, 10) || 24;
        if (r.pixKey !== undefined || isCreate) row.pix_key = r.pixKey || '';
        if (r.pixOwner !== undefined || isCreate) row.pix_owner = r.pixOwner || '';
        if (r.shippingNote !== undefined || isCreate) row.shipping_note = r.shippingNote || '';
        if (r.liveDrawNote !== undefined || isCreate) row.live_draw_note = r.liveDrawNote || '';
        if (r.privateContact !== undefined || isCreate) row.private_contact = r.privateContact || '';
        if (r.rules !== undefined || isCreate) row.rules = r.rules || '';
        if (r.status !== undefined || isCreate) row.status = r.status || 'active';

        const { error: rError } = await window.supabaseClient.from('raffles').upsert(row, { onConflict: 'organization_id,id' });
        if (rError) throw rError;

        // Sincronização estrita e bidirecional de prêmios (raffle_prizes)
        if (Array.isArray(r.prizes)) {
          if (r.prizes.length > 0) {
            const prizeRecords = r.prizes.map((p, idx) => ({
              organization_id: orgId,
              raffle_id: r.id,
              position: p.position || (idx + 1),
              description: p.description || `${idx + 1}º Prêmio`,
              winner_number: p.winnerNumber || null,
              winner_name: p.winnerName || ''
            }));
            const { error: pError } = await window.supabaseClient
              .from('raffle_prizes')
              .upsert(prizeRecords, { onConflict: 'organization_id,raffle_id,position' });
            if (pError) throw pError;

            // Remove prêmios obsoletos que foram excluídos na edição (ex: rifa passou de 3 para 2 prêmios)
            const keepPositions = r.prizes.map((p, idx) => p.position || (idx + 1));
            const { error: dError } = await window.supabaseClient
              .from('raffle_prizes')
              .delete()
              .eq('organization_id', orgId)
              .eq('raffle_id', r.id)
              .not('position', 'in', `(${keepPositions.join(',')})`);
            if (dError) throw dError;
          } else {
            // Rifa sem prêmios (ex: criada sem prêmio ou todos os prêmios foram removidos)
            const { error: dError } = await window.supabaseClient
              .from('raffle_prizes')
              .delete()
              .eq('organization_id', orgId)
              .eq('raffle_id', r.id);
            if (dError) throw dError;
          }
        }

        // Persiste cotas somente na criação ou quando a quantidade de números aumentar (evita 60 upserts + 60 mensagens Realtime em UPDATE_RAFFLE)
        const skipNums = !isCreate && op.payload && op.payload._skipNumbersSync === true;
        const addedFrom = (!isCreate && op.payload && op.payload._addedNumbersFrom) ? parseInt(op.payload._addedNumbersFrom, 10) : null;
        const decreasedTotal = !isCreate && op.payload && op.payload._decreasedTotal === true;

        if (!skipNums && Array.isArray(r.numbers) && r.numbers.length > 0 && (isCreate || addedFrom)) {
          const subset = isCreate
            ? r.numbers
            : r.numbers.filter(n => (parseInt(n.num, 10) || 0) >= addedFrom);

          if (subset.length > 0) {
            const numbersRows = subset.map(n => ({
              organization_id: orgId,
              raffle_id: r.id,
              num: parseInt(n.num, 10) || n.num,
              name: (n.status === 'available') ? '' : (n.name || ''),
              status: n.status || 'available',
              reserved_at: (n.status === 'available') ? null : (n.reservedAt || (n.status === 'reserved' ? new Date().toISOString() : null)),
              paid_at: (n.status === 'paid') ? (n.paidAt || new Date().toISOString()) : null
            }));
            const { error: nError } = await window.supabaseClient
              .from('raffle_numbers')
              .upsert(numbersRows, { onConflict: 'organization_id,raffle_id,num' });
            if (nError) throw nError;
          }
        }

        // Remove cotas obsoletas somente se a quantidade de cotas foi efetivamente reduzida
        if (decreasedTotal && r.totalNumbers && Number.isInteger(r.totalNumbers)) {
          const { error: dNumError } = await window.supabaseClient
            .from('raffle_numbers')
            .delete()
            .eq('organization_id', orgId)
            .eq('raffle_id', r.id)
            .gt('num', r.totalNumbers);
          if (dNumError) throw dNumError;
        }
        return true;
      }

      // 4. Excluir Rifa
      case 'DELETE_RAFFLE': {
        const { id } = op.payload;
        const { error } = await window.supabaseClient
          .from('raffles')
          .delete()
          .match({ organization_id: orgId, id: id });
        if (error) throw error;
        return true;
      }

      // 5. Criar / Atualizar Vale ou Prêmio
      case 'UPDATE_VALE':
      case 'CREATE_VALE': {
        const v = op.payload;
        const { error } = await window.supabaseClient.from('vales_prizes').upsert({
          organization_id: orgId,
          id: v.id,
          customer_name: v.customerName,
          customer_phone: v.customerPhone,
          type: v.type,
          raffle_ref: v.raffleRef,
          date_won: v.dateWon,
          initial_amount: v.initialAmount,
          current_balance: v.currentBalance,
          description: v.description,
          status: v.status,
          delivered_at: v.deliveredAt,
          notes: v.notes,
          exchanged_item: v.exchangedItem,
          difference_paid: v.differencePaid,
          exchange_notes: v.exchangeNotes,
          exchanged_at: v.exchangedAt
        });
        if (error) throw error;
        return true;
      }

      // 6. Excluir Vale
      case 'DELETE_VALE': {
        const { id } = op.payload;
        const { error } = await window.supabaseClient
          .from('vales_prizes')
          .delete()
          .match({ organization_id: orgId, id: id });
        if (error) throw error;
        return true;
      }

      // 7. Adicionar Transação de Vale
      case 'ADD_VALE_TRANSACTION': {
        const tx = op.payload;
        const { error } = await window.supabaseClient.from('vale_transactions').upsert({
          organization_id: orgId,
          id: tx.id,
          vale_id: tx.valeId,
          date: tx.date,
          item: tx.item,
          amount: tx.amount,
          remaining_balance: tx.remainingBalance,
          registered_by: tx.registeredBy
        });
        if (error) throw error;
        return true;
      }

      // 8. Criar / Atualizar Agendamento de Pesca
      case 'BOOK_FISHING':
      case 'UPDATE_FISHING': {
        const f = op.payload;
        const { error } = await window.supabaseClient.from('fishing_bookings').upsert({
          organization_id: orgId,
          id: f.id,
          client_name: f.clientName,
          client_phone: f.clientPhone,
          booking_type: f.bookingType,
          raffle_ref: f.raffleRef,
          prize_id: f.prizeId,
          start_date: f.startDate,
          end_date: f.endDate,
          dates: f.dates,
          total_days: f.totalDays,
          raffle_days: f.raffleDays,
          extra_days: f.extraDays,
          package_name: f.packageName,
          structure_type: f.structureType,
          fishermen_count: f.fishermenCount,
          boats_count: f.boatsCount,
          kayaks_count: f.kayaksCount,
          custom_structure: f.customStructure,
          total_amount: f.totalAmount,
          deposit_amount: f.depositAmount,
          remaining_amount: f.remainingAmount,
          payment_status: f.paymentStatus,
          payment_method: f.paymentMethod,
          notes: f.notes,
          guide_name: f.guideName,
          status: f.status
        });
        if (error) throw error;
        return true;
      }

      // 9. Excluir Agendamento de Pesca
      case 'DELETE_FISHING_BOOKING': {
        const { id } = op.payload;
        const { error } = await window.supabaseClient
          .from('fishing_bookings')
          .delete()
          .match({ organization_id: orgId, id: id });
        if (error) throw error;
        return true;
      }

      // 10. Criar / Atualizar Locação do Rancho
      case 'BOOK_RANCHO':
      case 'UPDATE_RANCHO': {
        const r = op.payload;
        const { error } = await window.supabaseClient.from('rancho_bookings').upsert({
          organization_id: orgId,
          id: r.id,
          client_name: r.clientName,
          client_phone: r.clientPhone,
          check_in_date: r.checkInDate,
          check_out_date: r.checkOutDate,
          total_days: r.totalDays,
          guests_count: r.guestsCount,
          total_amount: r.totalAmount,
          deposit_amount: r.depositAmount,
          remaining_amount: r.remainingAmount,
          payment_status: r.paymentStatus,
          payment_method: r.paymentMethod,
          notes: r.notes,
          status: r.status
        });
        if (error) throw error;
        return true;
      }

      // 11. Excluir Locação do Rancho
      case 'DELETE_RANCHO_BOOKING': {
        const { id } = op.payload;
        const { error } = await window.supabaseClient
          .from('rancho_bookings')
          .delete()
          .match({ organization_id: orgId, id: id });
        if (error) throw error;
        return true;
      }

      // 12. Ponto do Eduardo (Definir Dia)
      case 'SET_EDUARDO_DAY': {
        const d = op.payload;
        if (d.type === 'off') {
          await window.supabaseClient.from('eduardo_work_days')
            .delete()
            .match({ organization_id: orgId, date: d.date });
        } else {
          const { error } = await window.supabaseClient.from('eduardo_work_days').upsert({
            organization_id: orgId,
            date: d.date,
            type: d.type,
            hours_weight: d.hoursWeight,
            amount_due: d.amountDue,
            notes: d.notes
          });
          if (error) throw error;
        }
        return true;
      }

      // 13. Excluir Ponto do Eduardo
      case 'DELETE_EDUARDO_DAY': {
        const { date } = op.payload;
        const { error } = await window.supabaseClient
          .from('eduardo_work_days')
          .delete()
          .match({ organization_id: orgId, date: date });
        if (error) throw error;
        return true;
      }

      // 14. Atualizar Configurações Globais da Organização (com compactação/sanitização anti-egress)
      case 'UPDATE_SETTINGS': {
        const { key } = op.payload;
        let value = op.payload.value;
        if (key === 'boletos' && Array.isArray(value) && typeof window.stripBoletoHeavyFieldsForCloud === 'function') {
          value = window.stripBoletoHeavyFieldsForCloud(value);
        } else if (key === 'instagramPosts' && Array.isArray(value) && typeof window.compactInstagramPostsForCloud === 'function') {
          value = window.compactInstagramPostsForCloud(value);
        }
        const valStr = typeof value === 'string' ? value : JSON.stringify(value);
        const { error } = await window.supabaseClient.from('settings').upsert({
          organization_id: orgId,
          key: key,
          value: valStr
        });
        if (error) throw error;
        return true;
      }

      default:
        // NUNCA descartar silenciosamente operações desconhecidas!
        console.error('[SyncEngine] Tipo de operação desconhecido:', op.type);
        throw new Error(`Operação não suportada pelo motor de sincronização: ${op.type}`);
    }
  }

  // Resolução de Conflitos pelo Usuário na Central de Sincronização
  async resolveConflict(opId, action = 'accept_server') {
    const orgId = window.authManager ? window.authManager.getOrganizationId() : null;
    if (!orgId) return;

    if (action === 'accept_server' || action === 'dismiss') {
      await window.localDB.removeOperation(opId);
      this.conflicts = this.conflicts.filter(c => c.opId !== opId);
      // Recarrega os dados remotos para sincronizar a interface
      if (window.initAppState) {
        await window.initAppState();
        if (window.renderAll) window.renderAll();
      }
      this.updateStatus(this.conflicts.length > 0 ? 'conflict' : 'synced');
    } else if (action === 'force_override') {
      const op = await window.localDB.get('sync_queue', opId);
      if (op && op.payload) {
        op.payload.allowOverride = true;
        op.status = 'pending';
        op.retryCount = 0;
        await window.localDB.put('sync_queue', op);
        this.processQueue();
      }
    }
  }
}

window.syncEngine = new SyncEngine();
