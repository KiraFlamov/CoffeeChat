-- Состояние регистрации, сессий и чата. Тип записи входит в первичный ключ.
-- Для постоянных записей expires_at равен NULL.
CREATE TABLE IF NOT EXISTS auth_records (
    kind       Utf8 NOT NULL,
    record_id  String NOT NULL,
    payload    String NOT NULL,
    expires_at Timestamp,
    PRIMARY KEY (kind, record_id)
) WITH (
    TTL = Interval("PT0S") ON expires_at
);
