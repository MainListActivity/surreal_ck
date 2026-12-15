-- Candidate lookup only. The two pointers are visible only to readers entitled to
-- both metadata and citation; original rows retain all of their field permissions.
DEFINE TABLE IF NOT EXISTS content_citation_retrieval TYPE NORMAL SCHEMAFULL
  PERMISSIONS FOR select WHERE fn::content_reader_action(version, "metadata") AND fn::content_reader_action(version, "cite")
  FOR create, update, delete NONE;
DEFINE FIELD IF NOT EXISTS version ON TABLE content_citation_retrieval TYPE record<content_version>;
DEFINE FIELD IF NOT EXISTS citation ON TABLE content_citation_retrieval TYPE record<content_citation>;
DEFINE INDEX IF NOT EXISTS content_citation_retrieval_version ON TABLE content_citation_retrieval COLUMNS version;

-- Historical data is backfilled by the schema runner in bounded pages. New
-- citations are immutable; maintain the lookup atomically in the source insert.
DEFINE EVENT IF NOT EXISTS content_citation_retrieval_insert ON TABLE content_citation
  WHEN $event = "CREATE"
  THEN {
    LET $pointer = type::record("content_citation_retrieval", <string>$after.id);
    CREATE $pointer SET version = $after.document_version, citation = $after.id;
  };
