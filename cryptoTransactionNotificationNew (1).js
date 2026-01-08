import WebSocket from 'ws';
import fetch from 'node-fetch';
import { get } from 'http';

console.log('Connecting to wss://gamdom.com/socket.io/?EIO=3&transport=websocket\n');

// secret token cookie header
const COOKIE_HEADER = "secret_session_do_not_share=you_are_being_scammed_NEVER_send_this_to_anyone!_And_don't_expect_us_to_refund_you_either_if_you_get_scammed_by_sending_someone_the_value_of_this_cookie._None_of_our_support_will_ever_ask_you_for_it%2C_there_is_no_bullshit_secret_jackpot_you_get_by_ignoring_this%2C_you'll_just_get_your_money_taken._Whoever_you_have_been_interacting_with_is_a_scammer%2C_please_report_them_to_us.____________________________________________________________________________________________________________________________________________________________________________________________________________________________________________________________________________________________________________________________________________________________________________________________________________________________________________________________________________________________________________________________________________________________________________________________________________________.8850e19a-cf5f-433b-8a30-5b3430f60842";

// User API endpoint
const User_API_Endpoint = 'https://gamdom.com/client-api/admin/user/getUserInfo';

// slack webhook url
const SLACK_WEBHOOK_URL =  process.env.SLACK_WEBHOOK_URL;
const ENGINE_URL = 'wss://gamdom.com/socket.io/?EIO=3&transport=websocket';
const NAMESPACES_TO_JOIN = ['/chat', '/crypto'];
const RECONNECT_DELAY_MS = 5000;

const MIN_DEPOST_COINS = 20000 *1500; // $1 = 1500 coins    $20k = 20,000 * 1500 = 30,000,000 coins
const MIN_WITHDRAWAL_COINS = 4 *1500; // $1 = 1500 coins    $40k = 40,000 * 1500 = 60,000,000 coins

// Wallets / rates
const GET_WALLETS_URL = 'https://gamdom.com/client-api/profile/get-wallets';
const WALLETS_CACHE_TTL_MS = 15 * 60 * 1000; // 15 минут

// cache for wallets metadata
let walletsMetaCache = {
  wallets: null,
  fetchedAt: 0,
};
const HOT_WALLETS_USDC_ETH = [
  '0xHOTWALLETADDRESS1',
  '0xHOTWALLETADDRESS2',
];

// mapping of manager user IDs to Slack user IDs
const MANAGER_SLACK_MAP = {
  '16807883': 'U08QUENUV7X',// Alex
  '16331248': 'U07CBQEGPDF',// Mads
  '16450807': 'U07Q1APS38S',// Konstantine
};

// mapping of manager user IDs to Slack user IDs for withdrawal alerts
const MANAGER_SLACK_MAP_WITHDRAWAL = {
  '16807883': 'U08QUENUV7X',// Alex
  '16259775': 'U070SN4QT70', // Tebs
  '15614013': 'U06QU1HSLDU', // David
  '16808040': 'U08RKFCMCDN', // Anna
  '16147287': 'U06USB5SA9Z', // Roni
  '17972253': 'U09C8QGU5B3', // Marko
  '16538044': 'U081FC4DRNH', // Saroj
  '16538046': 'U081J7MHFD0'  // Markus
};

// multiplier to convert from subunit to main unit
const UNIT_SUBUNIT_FACTOR = {
  COINS: 1,              // coins уже в коинсах
  BTC_SATOSHI: 1e8,      // 1 BTC = 1e8 satoshi
  ETH_GWEI: 1e9,         // 1 ETH = 1e9 gwei
  LTC_LITOSHI: 1e8,      // 1 LTC = 1e8 litoshi
  TRX_SUN: 1e6,          // 1 TRX = 1e6 sun
  XRP_DROP: 1e6,         // 1 XRP = 1e6 drops
  DOGE_SHIBE: 1e8,       // 1 DOGE = 1e8 shibe
  SOL_LAMPORT: 1e9,      // 1 SOL = 1e9 lamports
};

let engineSid = '';
let pingInterval = 0;
let ws;
let pingTimer = null;

function connect() {
  console.log('\nOpening WebSocket connection...\n');

  ws = new WebSocket(ENGINE_URL, {
    headers: {
      Origin: 'https://gamdom.com',
      'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
      Cookie: COOKIE_HEADER
    }
  });

  ws.on('open', () => {
    console.log('TCP connection established - waiting for Engine.IO handshake...');
  });

  ws.on('message', (payload) => {
    const data = payload.toString();

    // Handle Engine.IO handshake (0{...})
    if (data.startsWith('0{')) {
      handleHandshake(data);
      return;
    }

    // Handle pong responses to our pings
    if (data === '3') {
      console.log('Received: 3 (pong)');
      return;
    }

    // Handle namespace join confirmations  
    if (data.startsWith('40')) {
      const namespace = data.length === 2 
        ? '/'  // just "40" means root namespace
        : data.slice(2, data.indexOf(','));  // "40/crypto," → '/crypto'
      console.log(`Joined namespace ${namespace}`);
      return;
    }

    // Handle Socket.IO events
    if (data.startsWith('42')) {
      logSocketIoEvent(data);
    }
  });

  ws.on('error', (err) => {
    console.error('WebSocket error:', err.message);
  });

  ws.on('close', (code, reason) => {
    console.log(`Connection closed (code=${code}, reason=${reason?.toString() || 'n/a'})`);
    console.log(`Reconnecting in ${RECONNECT_DELAY_MS / 1000}s...\n`);

    if (pingTimer) {
      clearInterval(pingTimer);
      pingTimer = null;
    }
    setTimeout(connect, RECONNECT_DELAY_MS);
  });
}

function handleHandshake(raw) {
  try {
    const payload = JSON.parse(raw.slice(1));
    engineSid = payload.sid;
    pingInterval = payload.pingInterval;

    console.log('Engine.IO SID:', engineSid);
    console.log('Ping interval:', pingInterval, 'ms\n');

    // Send probe
    ws.send('2probe');
    console.log('Sent: 2probe');

    // Join namespaces immediately
    NAMESPACES_TO_JOIN.forEach((ns) => {
      ws.send(`40${ns},`);
      console.log('Sent:', `40${ns},`, `(joining ${ns})`);
    });

    // Confirm upgrade
    ws.send('5');
    console.log('Sent: 5 (upgrade)\n');

    // Start ping loop
    startPingLoop();
  } catch (error) {
    console.error('Failed to parse handshake:', error);
  }
}

function startPingLoop() {
  if (pingInterval > 0) {
    if (pingTimer) clearInterval(pingTimer);
    pingTimer = setInterval(() => {
      if (ws && ws.readyState === WebSocket.OPEN) {
        ws.send('2');
      }
    }, pingInterval);
    console.log(`Started ping loop (every ${pingInterval}ms)\n`);
  }
}


async function getUserDetails(userId) {
  try {
    const response = await fetch(User_API_Endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Origin': 'https://gamdom.com',
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
        'Cookie': COOKIE_HEADER
      },
      body: JSON.stringify({ userid: userId })
    }); 

    if (!response.ok) { 
      throw new Error(`HTTP error! status: ${response.status}: ${response.statusText}`);
    }
    const userData = await response.json();
    return userData;
  } catch (error) {
    console.error('Error fetching user details:', error);
  }
}

async function getWalletsMeta() {
  const now = Date.now();
  if (walletsMetaCache.wallets && (now - walletsMetaCache.fetchedAt) < WALLETS_CACHE_TTL_MS) {
    return walletsMetaCache.wallets;
  }

  const res = await fetch(GET_WALLETS_URL, {
    method: 'POST',
    headers: {
      'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
      'Accept': 'application/json',
      'Origin': 'https://gamdom.com',
      'Referer': 'https://gamdom.com/',
      'Cookie': COOKIE_HEADER,
    },
	body: null
  });

  if (!res.ok) {
    throw new Error(`get-wallets error: ${res.status} ${res.statusText}`);
  }

  const data = await res.json();
  // data - array of wallet metadata objects
  walletsMetaCache = {
    wallets: Array.isArray(data) ? data : [],
    fetchedAt: now,
  };

  return walletsMetaCache.wallets;
}

function calculateCurrentBalanceUSD(userWallets = [], walletsMeta = []) {
  if (!Array.isArray(userWallets) || !Array.isArray(walletsMeta)) {
    return 0;
  }
  

  const metaByUnit = walletsMeta.reduce((acc, w) => {
    if (w && w.unit) {
      acc[w.unit] = w;
    }
    return acc;
  }, {});

  let totalUsd = 0;

  for (const wallet of userWallets) {
    if (!wallet) continue;

    const unit = wallet.unit;
    const balanceRaw = Number(wallet.balance || 0);
    if (!unit || !balanceRaw) continue;

    // COINS считаем отдельно
    if (unit === 'COINS') {
      // 1500 coins = 1 USD
      totalUsd += balanceRaw / 1500.0;
      continue;
    }

    const meta = metaByUnit[unit];
    if (!meta) continue;

    const priceUsd = Number(meta.cryptoPrice || 0); // price for 1 main unit in USD
    if (!priceUsd) continue;

    const factor = UNIT_SUBUNIT_FACTOR[unit] || 1; // protection against missing factor
    const amountCoin = balanceRaw / factor;        // balance in main unit
    const balanceUsd = amountCoin * priceUsd;

    totalUsd += balanceUsd;
  }

  return totalUsd;
}
function calculateSessionGgrFromAudit(auditLog = []) {
  if (!Array.isArray(auditLog) || auditLog.length === 0) {
    return 'FAILED';
  }

  const latestDeposit = auditLog
    .filter(log => log.log_type === 'deposit')
    .sort((a, b) => new Date(b.created) - new Date(a.created))[0];

  if (!latestDeposit) {
    return 'FAILED';
  }

  const depositTime = new Date(latestDeposit.created);

  let totalBets = 0;
  let totalBetWins = 0;

  for (const log of auditLog) {
    const logTime = new Date(log.created);
    if (logTime <= depositTime) continue;

    if (log.log_type === 'bet') {
      totalBets += Math.abs(log.coins_delta || 0);
    }

    if (log.log_type === 'bet_win') {
      totalBetWins += Math.abs(log.coins_delta || 0);
    }
  }

  const ggrUsd = (totalBets - totalBetWins) / 1500;
  return ggrUsd.toFixed(2);
}

function calculateHotWalletUsdcEth(walletsMeta = []) {
  if (!Array.isArray(walletsMeta)) {
    return 'FAILED';
  }

  let totalUsdc = 0;

  for (const wallet of walletsMeta) {
    if (!wallet) continue;

    if (
      wallet.currency === 'USDC' &&
      wallet.network === 'ETH' &&
      HOT_WALLETS_USDC_ETH.includes(wallet.address)
    ) {
      totalUsdc += Number(wallet.balance || 0);
    }
  }

  return totalUsdc.toFixed(2);
}



async function triggerWebhook(payload) {
  const res = await fetch(SLACK_WEBHOOK_URL, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });

  if (!res.ok) {
    throw new Error(`Webhook error: ${res.status} ${res.statusText}`);
  }
}

async function getUserAuditLog(userId, accountCreatedDate) {
  try {
    const now = new Date().toISOString();
    const after = accountCreatedDate ? new Date(accountCreatedDate).toISOString() : new Date(0).toISOString();
    
    const response = await fetch('https://gamdom.com/client-api/admin/user/getUserAuditLog', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Accept': '*/*',
        'Origin': 'https://gamdom.com',
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
        'Cookie': COOKIE_HEADER
      },
      body: JSON.stringify({
        id: { userid: userId },
        limit: null,
        after: after,
        before: now,
        ascending: false,
        filter: {
          log_type: ['withdrawal'],
          log_type_detail: []
        }
      })
    });

    if (!response.ok) {
      throw new Error(`HTTP error! status: ${response.status}: ${response.statusText}`);
    }
    
    const auditData = await response.json();
    return auditData;
  } catch (error) {
    console.error('Error fetching user audit log:', error);
    return null;
  }
}

function calculateTotalWithdrawalsFromAudit(auditLog) {
  // auditLog is directly the array of logs, not an object with a logs property
  //console.log('auditLog received for calculation:', auditLog);
  if (!auditLog || !Array.isArray(auditLog)) {
    return null;
  }
  
  let totalWithdrawalCoins = 0;
  
  for (const log of auditLog) {
    // Check if it's a withdrawal and the state is complete
    if (log.log_type === 'withdrawal' && 
        log.full_row && 
        log.full_row.state === 'confirmed') {
      // Use coins_delta for the amount
      totalWithdrawalCoins += Number(log.coins_delta || 0);
    }
  }
  console.log('Total withdrawal coins from audit log:', totalWithdrawalCoins);
  return (totalWithdrawalCoins / 1500).toFixed(2); // Convert to USD
}


async function logSocketIoEvent(raw) {
  let namespace = '/';
  let jsonStart = 2;

  if (raw[2] === '/') {
    const commaIdx = raw.indexOf(',');
    namespace = raw.slice(2, commaIdx);
    jsonStart = commaIdx + 1;
  }
  
  try {
    const [event, ...args] = JSON.parse(raw.slice(jsonStart));
    console.log(`namespace is: ${namespace} and event is: ${event}`);
    
    if (namespace === '/crypto' && event === 'adminTransactionChanged') {
      const txList = args[0] || [];
      
      for (const tx of txList) {
        const isDeposit = tx.type === 'deposit';
        const isCompleted = tx.state === 'complete';
        const isConfirmed = tx.state === 'confirmed';
        const isWithdrawal = tx.type === 'withdrawal';
        // const isMeetsMinAmount = tx.amount_coins >= MIN_DEPOST_COINS;

        //check thresholds
        const meetsDepositThreshold = isDeposit && tx.amount_coins >= MIN_DEPOST_COINS;
        const meetsWithdrawalThreshold = isWithdrawal && tx.amount_coins >= MIN_WITHDRAWAL_COINS;
        
        if ((isCompleted || isConfirmed) && (meetsDepositThreshold || meetsWithdrawalThreshold)) {
          // console.log('\n------------------------------------------------------------');
          // console.log('adminTransactionChanged on /crypto');
          // console.log('User ID:', tx.user_id);
          // console.log('Currency:', tx.currency);
          // console.log('Type:', tx.type);
          // console.log('State:', tx.state);
          // console.log('Amount crypto:', tx.amount_crypto);
          // console.log('Amount coins:', tx.amount_coins);
          // console.log('TXID:', tx.txid);
          // console.log('Created:', tx.created);
          // console.log('Changed:', tx.changed);
          // console.log('------------------------------------------------------------');

          // Fetch user details
          const userDetail = await getUserDetails(tx.user_id);

          if (userDetail) {
            // --- streamer filter START ---
            const rawTags = userDetail.tags;
            const tagsList = Array.isArray(rawTags)
              ? rawTags.map(t => String(t).trim().toLowerCase())
              : typeof rawTags === 'string'
                ? rawTags.split(',').map(t => t.trim().toLowerCase())
                : [];

            const isStreamer = tagsList.includes('streamer');

            if (isStreamer) {
              console.log(
                `Skipping user ${tx.user_id}: has 'streamer' tag in userDetail.tags`
              );
              continue; // skip slack webhook
            }
            //--- streamer filter END ---

            console.log(
              `User details is fetched for user ID: ${tx.user_id} and user details is: `,
              userDetail
            );

            const network = tx.currency.toUpperCase();
            const amountCoins = tx.amount_coins;
            const amountUSD = (amountCoins / 1500).toFixed(2); // converting coins to USD
            const playerStatus =
              userDetail.is_vip && userDetail.vip_active ? 'VIP' : 'Non-VIP';
            const totalDepositUSD = (
              userDetail.total_deposited / 1500
            ).toFixed(2); // converting coins to USD
            const wageredamountUSD = (
              (userDetail.wagered || 0) / 1500
            ).toFixed(2); // converting coins to USD
            const kycLevel2Status = userDetail.lvl2_status;

            // Fetch accurate withdrawal data from audit logs
            let totalWithdrawnUSD = "FAILED";
            if(isWithdrawal && meetsWithdrawalThreshold){
              try {
                const accountCreatedDate = userDetail.created;
                console.log(`Fetching audit log for user ID: ${tx.user_id} from account creation date: ${accountCreatedDate}`);

                const auditLog = await getUserAuditLog(tx.user_id, accountCreatedDate);
                const sessionGgrUsd = calculateSessionGgrFromAudit(auditLog);


                if(auditLog && Array.isArray(auditLog)){
                  console.log(`Audit log fetched for user ID: ${tx.user_id}, number of entries: ${auditLog.length}`);
                  const withdrawalCount = auditLog.filter(log => log.log_type === 'withdrawal' && log.full_row?.state === 'confirmed').length;
                  console.log(`Number of completed withdrawals in audit log: ${withdrawalCount}`);
                }

                const calculatedTotalWithdrawnUSD = calculateTotalWithdrawalsFromAudit(auditLog);
                if(calculatedTotalWithdrawnUSD !== null){
                  totalWithdrawnUSD = calculatedTotalWithdrawnUSD;
                }

            } catch (err) {
              console.error(`Failed to fetch or calculate total withdrawals for user ID: ${tx.user_id}:`, err);
              totalWithdrawnUSD = "FAILED";
            }
          }


            // manager => Slack ID
            const managerId = userDetail.manager_user_id;
            const managerSlackId =
              managerId != null ? MANAGER_SLACK_MAP[String(managerId)] : undefined;


            // manager for withdrawal alerts => Slack ID
            const managerSlackIdWithdrawal =
              managerId != null ? MANAGER_SLACK_MAP_WITHDRAWAL[String(managerId)] : undefined;

            let currentBalanceUSD = "FAILED";

            try {
              const walletsMeta = await getWalletsMeta();
              const hotWalletUsdcEth = calculateHotWalletUsdcEth(walletsMeta);

              const totalUsd = calculateCurrentBalanceUSD(
                userDetail.wallets || [],
                walletsMeta
              );
              
              // Validate totalUsd before using toFixed
              if (typeof totalUsd === "number" && !Number.isNaN(totalUsd)) {
                currentBalanceUSD = totalUsd.toFixed(2);
                console.log('currentBalanceUSD (via get-wallets) =', currentBalanceUSD);
              } else {
                console.log("currentBalanceUSD calculation returned invalid number");
              }

            } catch (err) {
              console.error('Failed to calculate current balance via get-wallets:', err);
              currentBalanceUSD = "FAILED";
            }

            // Build slack message based on type
            if(isDeposit && meetsDepositThreshold){
                const managerMentionSuffix = managerSlackId ? ` <@${managerSlackId}>` : '';
                // forming slack message
                const managerLine = managerSlackId
                  ? `*MANAGER:* <@${managerSlackId}>\n`
                  : '';
                const currentBalanceLine =
                  currentBalanceUSD === "FAILED"
                    ? `*CURRENT BALANCE:* FAILED\n`
                    : `*CURRENT BALANCE:* USD ${currentBalanceUSD}\n`;

                const slackMessageText =
                  `🚨 *High Deposit Alert*${managerMentionSuffix}\n\n` +
                  `*UID:* ${userDetail.id}\n` +
                  `*USERNAME:* ${userDetail.username}\n` +
                  managerLine +
                  `*PLAYER STATUS:* ${playerStatus}\n` +
                  `*DEPOSIT AMOUNT:* USD ${amountUSD}\n` +
                  `*NETWORK:* ${network}\n` +
                  currentBalanceLine +
                  `*TOTAL DEPOSITS:* USD ${totalDepositUSD}\n` +
                  `*WAGERED AMOUNT:* USD ${wageredamountUSD}\n` +
                  `*KYC Lvl 2 Status:* ${kycStatus}\n`;


                //webhook with the button to view user
                // await triggerWebhook({
                //   text: slackMessageText, // fallback text
                //   blocks: [
                //     {
                //       type: 'section',
                //       text: {
                //         type: 'mrkdwn',
                //         text: slackMessageText,
                //       },
                //     },
                //     {
                //       type: 'actions',
                //       elements: [
                //         {
                //           type: 'button',
                //           text: {
                //             type: 'plain_text',
                //             text: 'View in Admin Panel',
                //           },
                //           url: `https://gamdom.com/admin/user/${userDetail.id}`,
                //           style: 'primary',
                //         },
                //       ],
                //     },
                //   ],
                // });
                // console.log('Deposit slack message:', slackMessageText);
                console.log('skipping the webhook for deposit alert:', tx.user_id);
            }
            else if(isWithdrawal && meetsWithdrawalThreshold){  
              const managerWithdrawalMentionSuffix = managerSlackIdWithdrawal ? ` <@${managerSlackIdWithdrawal}>` : '';
              const withdrawalManagerLine = managerSlackIdWithdrawal
                ? `*Assigned VIP Host:* <@${managerSlackIdWithdrawal}>\n`
                : '';
              const currentBalanceLine = currentBalanceUSD === "FAILED"
                  ? `*REMAINING BALANCE:* FAILED\n`
                  : `*REMAINING BALANCE:* USD ${currentBalanceUSD}\n`;

              const totalWithdrawalsLine = totalWithdrawnUSD === "FAILED"
                ? `*TOTAL WITHDRAWALS (LIFETIME):* FAILED\n`
                : `*TOTAL WITHDRAWALS (LIFETIME):* USD ${totalWithdrawnUSD}\n`;

              const slackMessageText =
                `💰 *High Withdrawal Alert*${managerWithdrawalMentionSuffix}\n\n` +
                `*UID:* ${userDetail.id}\n` +
                `*USERNAME:* ${userDetail.username}\n` +
                `*PLAYER STATUS:* ${playerStatus}\n` +
                withdrawalManagerLine +
                `*REQUESTED WITHDRAWAL AMOUNT:* USD ${amountUSD}\n` +
                `*NETWORK:* ${network}\n` +
                currentBalanceLine +
                `*KYC LVL 2 STATUS:* ${kycLevel2Status}\n` +
                `*SESSION PROFIT (GGR since last deposit):* USD ${sessionGgrUsd}\n` +
                `*REMAINING HOT WALLET FUNDS (USDC · ETH):* ${hotWalletUsdcEth}\n` +
                `*TOTAL DEPOSITS (LIFETIME):* USD ${totalDepositUSD}\n` +
                totalWithdrawalsLine +
                `*TOTAL WAGERED (LIFETIME):* USD ${wageredamountUSD}\n`;

                console.log('Withdrawal slack message:', slackMessageText);

                console.log('Withdrawal alert sent for user ID:', tx.user_id);
            }
          }
        }
      }
    }
  } catch (error) {
    console.error('Failed to parse Socket.IO event:', error);
  }
}

console.log('Waiting for handshake frames...');
console.log('Press Ctrl+C to stop\n');
connect();
