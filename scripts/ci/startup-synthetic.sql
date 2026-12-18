-- Only synthetic traffic. Fixed metric names, no raw routes or event rows in output.
SELECT strftime('%Y-%m-%dT%H:00Z', ts/1000, 'unixepoch') AS hour, release, metric, count(*) AS n,
  sum(CASE WHEN lang='' AND device='' AND network='' AND country=''
             AND typeof(value) IN ('real','integer') AND value=CAST(value AS INTEGER) AND value BETWEEN 0 AND 600000
             AND path=CASE WHEN metric IN ('TOKEN_START','PICKER_READY') THEN '/auth/callback'
                           WHEN metric='CELL_EDITABLE' THEN '/w/:slug/wb/:workbookId'
                           ELSE '/w/:slug' END THEN 0 ELSE 1 END) AS invalid
FROM rum_vital
WHERE ts >= ?1 AND ts < ?2 AND syn=1
  AND metric IN ('TOKEN_START','PICKER_READY','BOOK_COLD','BOOK_HOT','CELL_EDITABLE')
GROUP BY hour, release, metric ORDER BY hour, release, metric
