PRAGMA foreign_keys=OFF;
BEGIN TRANSACTION;
CREATE TABLE progress(
      word TEXT PRIMARY KEY, stage INTEGER NOT NULL DEFAULT 0, due INTEGER NOT NULL,
      mastered INTEGER NOT NULL DEFAULT 0, last_mistake TEXT, updated INTEGER NOT NULL, first_marked INTEGER
    );
INSERT INTO progress VALUES('apple',1,172800001,0,NULL,1,1);
CREATE TABLE notes(key TEXT PRIMARY KEY, value TEXT NOT NULL, updated INTEGER NOT NULL);
CREATE TABLE inbox(
      id INTEGER PRIMARY KEY, kind TEXT NOT NULL, payload TEXT NOT NULL, status TEXT NOT NULL,
      attempts INTEGER NOT NULL DEFAULT 0, grants TEXT NOT NULL DEFAULT '[]', pending_action TEXT,
      error TEXT, created INTEGER NOT NULL, updated INTEGER NOT NULL,
      failures INTEGER NOT NULL DEFAULT 0, retry_at INTEGER NOT NULL DEFAULT 0, missed INTEGER NOT NULL DEFAULT 0
    );
INSERT INTO inbox VALUES(1,'quiz','{"kind":"quiz","words":[{"word":"apple","meanings":["苹果"],"stage":0,"due":0,"mastered":false,"last_mistake":null},{"word":"walk","meanings":["走"],"stage":0,"due":0,"mastered":false,"last_mistake":null}],"source":"timer"}','done',0,'[]',NULL,NULL,1,1,0,0,0);
INSERT INTO inbox VALUES(2,'news','{"kind":"news"}','done',0,'[]',NULL,NULL,2,2,0,0,0);
INSERT INTO inbox VALUES(3,'grade','{"kind":"grade"}','done',0,'[]',NULL,NULL,3,3,0,0,0);
CREATE TABLE timers(
      id TEXT PRIMARY KEY, kind TEXT NOT NULL, due INTEGER NOT NULL,
      every_ms INTEGER NOT NULL, paused INTEGER NOT NULL DEFAULT 0
    );
INSERT INTO timers VALUES('review','quiz',1797908400000,86400000,1);
INSERT INTO timers VALUES('smalltalk','smalltalk',1797904453444,7200000,1);
CREATE TABLE chat_settings(
      unit TEXT PRIMARY KEY CHECK(unit IN ('day','minute')),
      policy TEXT NOT NULL DEFAULT 'strict' CHECK(policy IN ('strict','relaxed')),
      interval_ms INTEGER
    );
INSERT INTO chat_settings VALUES('day','strict',NULL);
CREATE TABLE outbox(
      id INTEGER PRIMARY KEY, job_id INTEGER, kind TEXT NOT NULL, body TEXT NOT NULL,
      status TEXT NOT NULL, created INTEGER NOT NULL
    );
INSERT INTO outbox VALUES(1,1,'quiz',unistr('1 | 中译英 | 苹果 |\u000a2 | 中译英 | 走 |'),'read',1);
INSERT INTO outbox VALUES(2,2,'news','简报','unread',2);
CREATE TABLE heartbeat(
      name TEXT PRIMARY KEY, pid INTEGER, state TEXT, detail TEXT, beat INTEGER, beats INTEGER, started INTEGER
    );
CREATE TABLE model_calls(
      id INTEGER PRIMARY KEY, ref TEXT NOT NULL, role TEXT NOT NULL, model TEXT NOT NULL,
      system_version TEXT NOT NULL, prompt_version TEXT, identity_version TEXT, context TEXT NOT NULL,
      tools TEXT NOT NULL, started INTEGER NOT NULL, state TEXT NOT NULL DEFAULT '调用中',
      events TEXT NOT NULL DEFAULT ''
    );
CREATE TABLE marks(
      job_id INTEGER, word TEXT, correct INTEGER NOT NULL, PRIMARY KEY(job_id, word)
    );
INSERT INTO marks VALUES(3,'apple',1);
CREATE TABLE identity_schema(version INTEGER PRIMARY KEY);
INSERT INTO identity_schema VALUES(2);
CREATE TABLE agent_identity(
      slot INTEGER PRIMARY KEY CHECK(slot=1), agent_id TEXT NOT NULL UNIQUE CHECK(length(agent_id)=36),
      registered_at INTEGER NOT NULL, origin TEXT NOT NULL CHECK(origin IN ('created','adopted-v1'))
    );
INSERT INTO agent_identity VALUES(1,'05fd3401-b1f5-4631-986a-8df6bcde0a1a',1797897253442,'created');
CREATE TABLE identity_events(
      agent_id TEXT PRIMARY KEY, registered_at INTEGER NOT NULL, origin TEXT NOT NULL
    );
INSERT INTO identity_events VALUES('05fd3401-b1f5-4631-986a-8df6bcde0a1a',1797897253442,'created');
CREATE TABLE goal_owner(slot INTEGER PRIMARY KEY CHECK(slot=1), agent_id TEXT NOT NULL);
INSERT INTO goal_owner VALUES(1,'05fd3401-b1f5-4631-986a-8df6bcde0a1a');
CREATE TABLE goals(
        id INTEGER PRIMARY KEY, parent INTEGER REFERENCES goals, objective TEXT NOT NULL,
        state TEXT NOT NULL, evidence INTEGER UNIQUE REFERENCES goal_feedback, reason TEXT NOT NULL,
        CHECK(parent IS NULL OR parent<id)
      );
INSERT INTO goals VALUES(1,NULL,'记住单词','paused',NULL,'设定长期目标');
CREATE TABLE goal_events(
        id INTEGER PRIMARY KEY, goal INTEGER NOT NULL REFERENCES goals, actor TEXT NOT NULL,
        detail TEXT NOT NULL, created INTEGER NOT NULL
      );
INSERT INTO goal_events VALUES(1,1,'监护人','设定长期目标',1797897253447);
INSERT INTO goal_events VALUES(2,1,'监护人','授权 Words.reduceHint 一题，9999 天，规划 2 次',1797897253450);
INSERT INTO goal_events VALUES(3,1,'监护人','已暂停',1797897253451);
CREATE TABLE goal_grants(
        id INTEGER PRIMARY KEY, goal INTEGER NOT NULL REFERENCES goals, expires INTEGER NOT NULL,
        calls INTEGER NOT NULL, revoked INTEGER
      );
INSERT INTO goal_grants VALUES(1,1,2661810853450,2,NULL);
CREATE TABLE goal_feedback(
        id INTEGER PRIMARY KEY, goal INTEGER NOT NULL REFERENCES goals, grade INTEGER NOT NULL REFERENCES inbox,
        word TEXT NOT NULL, body TEXT, fingerprint TEXT NOT NULL, created INTEGER NOT NULL,
        revision INTEGER UNIQUE REFERENCES goal_feedback, grant_id INTEGER REFERENCES goal_grants,
        phase TEXT NOT NULL, UNIQUE(goal,grade,word,fingerprint)
      );
CREATE TABLE goal_plans(
        id INTEGER PRIMARY KEY, child INTEGER UNIQUE NOT NULL REFERENCES goals,
        sense TEXT NOT NULL, kind TEXT NOT NULL, text TEXT NOT NULL, expected TEXT NOT NULL,
        stop_when TEXT NOT NULL, state TEXT NOT NULL DEFAULT 'waiting',
        quiz INTEGER UNIQUE REFERENCES inbox, grade INTEGER UNIQUE REFERENCES inbox
      );
CREATE TABLE news_schema(version INTEGER PRIMARY KEY, manual_cursor INTEGER NOT NULL);
INSERT INTO news_schema VALUES(2,0);
CREATE TABLE news_interests(
        id INTEGER PRIMARY KEY, name TEXT NOT NULL, normalized TEXT NOT NULL UNIQUE,
        state TEXT NOT NULL DEFAULT 'active', resumed INTEGER NOT NULL DEFAULT 0
      );
INSERT INTO news_interests VALUES(1,'机器人','机器人','active',0);
CREATE TABLE news_grants(
        id INTEGER PRIMARY KEY, goal INTEGER NOT NULL REFERENCES goals, interests TEXT NOT NULL,
        source TEXT NOT NULL, expires INTEGER NOT NULL, rounds INTEGER NOT NULL,
        used INTEGER NOT NULL DEFAULT 0, cursor INTEGER NOT NULL DEFAULT 0, due INTEGER NOT NULL,
        revoked INTEGER, skip TEXT, flex INTEGER NOT NULL DEFAULT 0, CHECK(used BETWEEN 0 AND rounds)
      );
INSERT INTO news_grants VALUES(1,1,'[1]','example.org',2661810853451,3,1,0,1797958800000,NULL,NULL,0);
CREATE TABLE news_runs(
        job_id INTEGER PRIMARY KEY REFERENCES inbox, request_id TEXT UNIQUE, grant_id INTEGER REFERENCES news_grants,
        due INTEGER, interest INTEGER REFERENCES news_interests, topic TEXT NOT NULL, source TEXT NOT NULL,
        question_id INTEGER REFERENCES news_questions, pick TEXT, stage TEXT, next TEXT DEFAULT 'search',
        reserved INTEGER, outcome TEXT, reason TEXT, schedule_id INTEGER REFERENCES news_schedules, UNIQUE(grant_id,due)
      );
INSERT INTO news_runs VALUES(2,NULL,NULL,NULL,NULL,'机器人','example.org',NULL,NULL,NULL,NULL,NULL,'report',NULL,NULL);
CREATE TABLE news_questions(
        id INTEGER PRIMARY KEY, interest INTEGER REFERENCES news_interests, grant_id INTEGER REFERENCES news_grants,
        job_id INTEGER NOT NULL REFERENCES news_runs, parent INTEGER REFERENCES news_questions,
        question TEXT NOT NULL, needed TEXT NOT NULL, conclusion TEXT NOT NULL DEFAULT '',
        earliest INTEGER NOT NULL, state TEXT NOT NULL, origin_report INTEGER REFERENCES news_reports
      );
CREATE TABLE news_steps(
        job_id INTEGER NOT NULL REFERENCES news_runs, stage TEXT NOT NULL, started INTEGER NOT NULL,
        ended INTEGER, state TEXT NOT NULL, PRIMARY KEY(job_id,stage)
      );
CREATE TABLE news_sources(
        job_id INTEGER NOT NULL REFERENCES news_runs, id TEXT NOT NULL, title TEXT NOT NULL, url TEXT NOT NULL,
        origin TEXT NOT NULL, published TEXT, excerpt TEXT NOT NULL, fingerprint TEXT NOT NULL,
        fetched INTEGER NOT NULL, PRIMARY KEY(job_id,id)
      );
CREATE TABLE news_reports(
        id INTEGER PRIMARY KEY, job_id INTEGER NOT NULL UNIQUE REFERENCES news_runs,
        question_id INTEGER REFERENCES news_questions, previous INTEGER REFERENCES news_reports,
        summary TEXT NOT NULL, body TEXT NOT NULL, sources TEXT NOT NULL
      );
INSERT INTO news_reports VALUES(1,2,NULL,NULL,'简报','原始内容','[]');
CREATE TABLE news_follows(
        question_id INTEGER PRIMARY KEY REFERENCES news_questions, job_id INTEGER UNIQUE NOT NULL REFERENCES news_runs
      );
CREATE TABLE news_fetches(
        job_id INTEGER REFERENCES news_runs, stage TEXT, source TEXT, state TEXT, detail TEXT,
        started INTEGER, ended INTEGER, PRIMARY KEY(job_id,stage,source)
      );
CREATE TABLE news_schedules(
        id INTEGER PRIMARY KEY, grant_id INTEGER NOT NULL REFERENCES news_grants,
        rule TEXT NOT NULL, state TEXT NOT NULL DEFAULT 'active', binding TEXT, due INTEGER NOT NULL
      );
CREATE TABLE coach_schema(version INTEGER PRIMARY KEY, active INTEGER NOT NULL);
INSERT INTO coach_schema VALUES(1,0);
CREATE TABLE coach_dispatches(
        source_key TEXT PRIMARY KEY, job_id INTEGER NOT NULL UNIQUE REFERENCES inbox(id)
      );
INSERT INTO coach_dispatches VALUES('job:1',1);
CREATE TABLE coach_rounds(
        quiz_id INTEGER PRIMARY KEY REFERENCES inbox(id), session_id INTEGER NOT NULL,
        quiz TEXT NOT NULL, words TEXT NOT NULL, sheet TEXT NOT NULL,
        status TEXT NOT NULL CHECK(status IN ('answering','grading','detached','completed','failed','abandoned','hidden')),
        grade_id INTEGER UNIQUE REFERENCES inbox(id)
      );
INSERT INTO coach_rounds VALUES(1,2,unistr('1 | 中译英 | 苹果 |\u000a2 | 中译英 | 走 |'),'[{"word":"apple","meanings":["苹果"],"stage":0,"due":0,"mastered":false,"last_mistake":null},{"word":"walk","meanings":["走"],"stage":0,"due":0,"mastered":false,"last_mistake":null}]','{"total":2,"whole":false,"index":1,"answers":["apple"],"done":false}','answering',NULL);
CREATE TABLE sm_schema(version INTEGER PRIMARY KEY);
INSERT INTO sm_schema VALUES(1);
CREATE TABLE sm_sessions(
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        title TEXT NOT NULL, kind TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
        last_seen_event_id INTEGER NOT NULL DEFAULT 0,
        pi_id TEXT UNIQUE, pi_file TEXT UNIQUE,
        storage_state TEXT NOT NULL DEFAULT 'draft'
          CHECK(storage_state IN ('draft','reserved','ready','unavailable'))
      );
INSERT INTO sm_sessions VALUES(1,'昨天','chat',1797897253446,1797897253446,0,NULL,NULL,'draft');
INSERT INTO sm_sessions VALUES(2,'定时复习','quiz',1797897253452,1797897253453,0,NULL,NULL,'draft');
CREATE TABLE sm_selection(
        id INTEGER PRIMARY KEY CHECK(id=1), selected_id INTEGER REFERENCES sm_sessions(id)
      );
INSERT INTO sm_selection VALUES(1,2);
CREATE TABLE sm_refs(ref TEXT PRIMARY KEY, session_id INTEGER NOT NULL REFERENCES sm_sessions(id));
INSERT INTO sm_refs VALUES('topic:a46ac45a-9b6c-4ae9-9e0d-a30f85dbaa33',1);
INSERT INTO sm_refs VALUES('job:1',2);
CREATE TABLE sm_events(
        id INTEGER PRIMARY KEY AUTOINCREMENT, session_id INTEGER NOT NULL REFERENCES sm_sessions(id),
        source_key TEXT NOT NULL UNIQUE, kind TEXT NOT NULL, payload TEXT, digest TEXT NOT NULL,
        status TEXT NOT NULL, run_id TEXT UNIQUE, created_at INTEGER NOT NULL, error TEXT, entry_id TEXT,
        CHECK((kind='input' AND status IN ('queued','running','completed','interrupted','resolved','failed'))
          OR (kind='context' AND status IN ('pending','applied')))
      );
CREATE TABLE news_telegram_offsets(bot TEXT PRIMARY KEY, cursor INTEGER NOT NULL);
INSERT INTO news_telegram_offsets VALUES('42',123);
INSERT INTO sqlite_sequence VALUES('sm_sessions',2);
CREATE VIEW trial_rights AS
        SELECT p.id AS planId, p.state, p.child, p.quiz, f.word, p.sense, p.kind, p.text, a.id AS grant_id, a.expires,
          CASE WHEN parent.state!='active' THEN '父目标已暂停或终止'
               WHEN child.state!='active' THEN '子目标已暂停或终止'
               WHEN f.phase!='planned' THEN '依据已失效'
               WHEN a.revoked IS NOT NULL THEN '授权已撤回'
               WHEN EXISTS(SELECT 1 FROM goal_plans other JOIN goals g ON other.child=g.id
                 JOIN goal_feedback e ON g.evidence=e.id
                 WHERE e.grant_id=a.id AND other.id!=p.id AND other.quiz IS NOT NULL)
               THEN '试用额度已用完' END AS blocked
        FROM goal_plans p JOIN goals child ON child.id=p.child JOIN goals parent ON parent.id=child.parent
        JOIN goal_feedback f ON f.id=child.evidence JOIN goal_grants a ON a.id=f.grant_id;
CREATE INDEX calls_by_ref ON model_calls(ref);
CREATE UNIQUE INDEX current_grant ON goal_grants(goal) WHERE revoked IS NULL;
CREATE UNIQUE INDEX current_news_grant ON news_grants(goal) WHERE revoked IS NULL;
CREATE INDEX pending_news ON news_runs(grant_id) WHERE outcome IS NULL OR outcome='unknown';
CREATE INDEX due_news ON news_questions(grant_id,interest,earliest) WHERE state='waiting';
CREATE UNIQUE INDEX distinct_news_schedule ON news_schedules(grant_id,rule) WHERE state!='removed';
CREATE UNIQUE INDEX one_news_delivery ON outbox(job_id) WHERE kind='news';
CREATE UNIQUE INDEX coach_active_round ON coach_rounds((1))
        WHERE status IN ('answering','grading','detached');
CREATE INDEX sm_queue ON sm_events(status,id);
CREATE INDEX sm_history ON sm_events(session_id,status,id);
COMMIT;
