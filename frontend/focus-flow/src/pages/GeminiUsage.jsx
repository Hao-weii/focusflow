const labels = { answer: '學生問答', embedding: '課程搜尋', script: '數位分身腳本', recut: '原片剪輯' };
const number = new Intl.NumberFormat('zh-TW');
const money = new Intl.NumberFormat('zh-TW', { style: 'currency', currency: 'USD', maximumFractionDigits: 6 });
const cell = { textAlign: 'left', padding: '6px 12px 6px 0' };

export function GeminiUsage({ usage }) {
  const rows = usage?.rows || [];
  const totals = rows.reduce((sum, row) => ({
    cost: sum.cost + row.cost, unpriced: sum.unpriced + row.unpriced, calls: sum.calls + row.calls,
  }), { cost: 0, unpriced: 0, calls: 0 });
  return <section className="card" aria-labelledby="usage-heading" style={{ padding: 22, marginBottom: 12 }}>
    <h2 id="usage-heading" style={{ fontSize: 15, margin: 0 }}>目前金鑰近 7 天用量</h2>
    {!usage ? <p role="status">暫時無法取得用量統計。</p> : <>
      <p>以台灣時間計算。本站從 {new Date(usage.startedAt).toLocaleDateString('zh-TW', { timeZone: 'Asia/Taipei' })} 開始記錄成功回應，涵蓋問答、課程搜尋和短片講稿。金鑰測試、影音上傳及離線工作另計。</p>
      {usage.incomplete && <p role="status">部分用量紀錄寫入失敗，以下數字可能偏低。</p>}
      {rows.length === 0 ? <p>這段期間尚無這把金鑰的用量紀錄。</p> : <>
        <p><strong>標準付費方案估算小計 {totals.calls > totals.unpriced ? money.format(totals.cost) : '尚無可估算金額'}</strong>
          {totals.unpriced > 0 && <span>（另有 {totals.unpriced} 次無法估價）</span>}</p>
        <div style={{ overflowX: 'auto' }}><table style={{ width: '100%', fontSize: 13 }}>
          <caption style={{ textAlign: 'left' }}>每日用量明細</caption>
          <thead><tr>{['日期', '功能與模型', '呼叫次數', '已知 token', '估算費用'].map((label) => <th key={label} scope="col" style={cell}>{label}</th>)}</tr></thead>
          <tbody>{rows.map((row) => <tr key={[row.day, row.feature, row.model].join(':')}>
            <td style={cell}>{row.day}</td><td style={cell}>{labels[row.feature] || row.feature}<br />{row.model}</td>
            <td style={cell}>{number.format(row.calls)}</td>
            <td style={cell}>{row.calls > row.missingTokens ? number.format(row.tokens) : '—'}{row.missingTokens > 0 && <small>（{row.missingTokens} 次缺資料）</small>}</td>
            <td style={cell}>{row.calls > row.unpriced ? money.format(row.cost) : '—'}</td>
          </tr>)}</tbody>
        </table></div>
        <p>美元估算依呼叫時的模型牌價計算。免費額度、折扣及實際扣款請以 Google 帳單為準。</p>
      </>}
    </>}
  </section>;
}
