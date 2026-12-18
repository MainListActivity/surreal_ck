-- Bind ?1 and ?2 to UTC milliseconds [start, end). Type-7 linear interpolation.
WITH samples AS (
  SELECT date(ts/1000, 'unixepoch') AS day, release, metric, value
  FROM rum_vital
  WHERE ts >= ?1 AND ts < ?2 AND syn = 0
    AND metric IN ('TOKEN_START','PICKER_READY','BOOK_COLD','BOOK_HOT','CELL_EDITABLE')
    AND length(release)=40 AND release NOT GLOB '*[^a-f0-9]*'
    AND typeof(value) IN ('integer','real') AND value BETWEEN 0 AND 600000
    AND path = CASE WHEN metric IN ('TOKEN_START','PICKER_READY') THEN '/auth/callback'
                    WHEN metric='CELL_EDITABLE' THEN '/w/:slug/wb/:workbookId'
                    ELSE '/w/:slug' END
), ranked AS (
  SELECT *, row_number() OVER (PARTITION BY day,release,metric ORDER BY value)-1 AS pos,
         count(*) OVER (PARTITION BY day,release,metric) AS n
  FROM samples
), levels(p) AS (VALUES(50),(75),(95)), percentiles AS (
  SELECT day, release, metric, n, p,
    min(value) + (max(value)-min(value))*(((n-1)*p)%100)/100.0 AS ms
  FROM ranked CROSS JOIN levels
  WHERE pos IN (((n-1)*p)/100, ((n-1)*p)/100+1)
  GROUP BY day, release, metric, n, p
)
SELECT day, release, metric, n,
  max(CASE WHEN p=50 THEN ms END) AS p50,
  max(CASE WHEN p=75 THEN ms END) AS p75,
  max(CASE WHEN p=95 THEN ms END) AS p95
FROM percentiles GROUP BY day, release, metric, n
ORDER BY day, release, metric
