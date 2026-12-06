-- 表决议题事项类型（《企业破产法》第 59 条第 3 款）：
-- other（默认/存量）：未放弃优先受偿权的有财产担保债权人享有表决权（计入人数基数，不计入无财产担保金额基数）；
-- conciliation_agreement（和解协议）/ distribution_plan（破产财产分配方案）：未放弃优先受偿权的有财产担保债权人不享有表决权。
DEFINE FIELD IF NOT EXISTS matter_type ON TABLE roster_meeting_poll TYPE option<string> READONLY
  ASSERT $value = NONE OR $value INSIDE ['other', 'conciliation_agreement', 'distribution_plan'];
