const labels = { answer: '學生問答', embedding: '課程搜尋', script: '數位分身腳本', recut: '原片剪輯' };
const number = new Intl.NumberFormat('zh-TW');
const money = new Intl.NumberFormat('zh-TW', { style: 'currency', currency: 'USD', maximumFractionDigits: 6 });

// 層級：標題 → 說明（小、淡） → 估算小計（重點數字） → 明細表 → 註腳（最小、最淡）。
const muted = { fontSize: 12, lineHeight: 1.7, color: 'rgba(255,255,255,0.5)', margin: 0 };
const headCell = { textAlign: 'left', padding: '10px 12px 10px 0', fontSize: 11.5, fontWeight: 600, color: 'rgba(255,255,255,0.45)', borderBottom: '1px solid rgba(255,255,255,0.08)', whiteSpace: 'nowrap' };
const bodyCell = { textAlign: 'left', padding: '10px 12px 10px 0', verticalAlign: 'top', borderBottom: '1px solid rgba(255,255,255,0.05)', color: 'rgba(255,255,255,0.82)' };
const numCell = { ...bodyCell, textAlign: 'right', fontVariantNumeric: 'tabular-nums', whiteSpace: 'nowrap' };
const numHead = { ...headCell, textAlign: 'right' };

export function GeminiUsage({ usage }) {
  const rows = usage?.rows || [];
  const totals = rows.reduce((sum, row) => ({
    cost: sum.cost + row.cost, unpriced: sum.unpriced + row.unpriced, calls: sum.calls + row.calls,
  }), { cost: 0, unpriced: 0, calls: 0 });
  return <section className="card" aria-labelledby="usage-heading" style={{ padding: 22, marginBottom: 12 }}>
    <h2 id="usage-heading" style={{ fontFamily: "'Space Grotesk',sans-serif", fontSize: 15, fontWeight: 700, color: '#fff', margin: '0 0 6px' }}>目前金鑰近 7 天用量</h2>
    {!usage ? <p role="status" style={muted}>暫時無法取得用量統計。</p> : <>
      <p style={muted}>以台灣時間計算。本站從 {new Date(usage.startedAt).toLocaleDateString('zh-TW', { timeZone: 'Asia/Taipei' })} 開始記錄成功回應，涵蓋問答、課程搜尋和短片講稿。金鑰測試、影音上傳及離線工作另計。</p>
      {usage.incomplete && <p role="status" style={{ ...muted, color: '#fcd34d', marginTop: 6 }}>部分用量紀錄寫入失敗，以下數字可能偏低。</p>}
      {rows.length === 0 ? <p style={{ ...muted, marginTop: 14 }}>這段期間尚無這把金鑰的用量紀錄。</p> : <>
        <div style={{ marginTop: 16, padding: '14px 16px', borderRadius: 12, background: 'rgba(241,79,33,0.08)', border: '1px solid rgba(241,79,33,0.2)', display: 'flex', flexWrap: 'wrap', alignItems: 'baseline', gap: '4px 14px' }}>
          <span style={{ fontSize: 12, color: 'rgba(255,255,255,0.6)' }}>標準付費方案估算小計</span>
          <strong style={{ fontFamily: "'Space Grotesk',sans-serif", fontSize: 22, fontWeight: 700, color: '#F14F21', fontVariantNumeric: 'tabular-nums' }}>
            {totals.calls > totals.unpriced ? money.format(totals.cost) : '尚無可估算金額'}
          </strong>
          {totals.unpriced > 0 && <span style={{ fontSize: 12, color: 'rgba(255,255,255,0.5)' }}>另有 {totals.unpriced} 次無法估價</span>}
        </div>
        <div style={{ overflowX: 'auto', marginTop: 18 }}><table style={{ width: '100%', minWidth: 520, fontSize: 13, borderCollapse: 'collapse' }}>
          <caption style={{ textAlign: 'left', fontSize: 13, fontWeight: 700, color: 'rgba(255,255,255,0.85)', paddingBottom: 6 }}>每日用量明細</caption>
          <thead><tr>
            <th scope="col" style={headCell}>日期</th>
            <th scope="col" style={headCell}>功能與模型</th>
            <th scope="col" style={numHead}>呼叫次數</th>
            <th scope="col" style={numHead}>已知 token</th>
            <th scope="col" style={{ ...numHead, paddingRight: 0 }}>估算費用</th>
          </tr></thead>
          <tbody>{rows.map((row) => <tr key={[row.day, row.feature, row.model].join(':')}>
            <td style={{ ...bodyCell, whiteSpace: 'nowrap', color: 'rgba(255,255,255,0.6)', fontVariantNumeric: 'tabular-nums' }}>{row.day}</td>
            <td style={bodyCell}>
              <div style={{ color: '#fff', fontWeight: 600 }}>{labels[row.feature] || row.feature}</div>
              <div style={{ fontSize: 11.5, color: 'rgba(255,255,255,0.45)', marginTop: 2 }}>{row.model}</div>
            </td>
            <td style={numCell}>{number.format(row.calls)}</td>
            <td style={numCell}>{row.calls > row.missingTokens ? number.format(row.tokens) : '—'}{row.missingTokens > 0 && <small style={{ display: 'block', color: 'rgba(255,255,255,0.45)' }}>{row.missingTokens} 次缺資料</small>}</td>
            <td style={{ ...numCell, paddingRight: 0, color: '#fff', fontWeight: 600 }}>{row.calls > row.unpriced ? money.format(row.cost) : '—'}</td>
          </tr>)}</tbody>
        </table></div>
        <p style={{ ...muted, fontSize: 11.5, color: 'rgba(255,255,255,0.4)', marginTop: 14 }}>美元估算依呼叫時的模型牌價計算。免費額度、折扣及實際扣款請以 Google 帳單為準。</p>
      </>}
    </>}
  </section>;
}
