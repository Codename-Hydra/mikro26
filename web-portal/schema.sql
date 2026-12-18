-- PostgreSQL database dump
--


-- Dumped from database version 17.12 (Debian 17.12-0+deb13u1)
-- Dumped by pg_dump version 17.12 (Debian 17.12-0+deb13u1)

SET statement_timeout = 0;
SET lock_timeout = 0;
SET idle_in_transaction_session_timeout = 0;
SET transaction_timeout = 0;
SET client_encoding = 'UTF8';
SET standard_conforming_strings = on;
SELECT pg_catalog.set_config('search_path', '', false);
SET check_function_bodies = false;
SET xmloption = content;
SET client_min_messages = warning;
SET row_security = off;

--
-- Name: pgcrypto; Type: EXTENSION; Schema: -; Owner: -
--

CREATE EXTENSION IF NOT EXISTS pgcrypto WITH SCHEMA public;


--
-- Name: EXTENSION pgcrypto; Type: COMMENT; Schema: -; Owner: 
--

COMMENT ON EXTENSION pgcrypto IS 'cryptographic functions';


SET default_tablespace = '';

SET default_table_access_method = heap;

--
-- Name: audit_logs; Type: TABLE; Schema: public; Owner: vpnportal
--

CREATE TABLE public.audit_logs (
    id bigint NOT NULL,
    actor_user_id uuid,
    action text NOT NULL,
    target_type text,
    target_id text,
    metadata jsonb DEFAULT '{}'::jsonb NOT NULL,
    ip_address text,
    created_at timestamp with time zone DEFAULT now() NOT NULL
);


ALTER TABLE public.audit_logs OWNER TO vpnportal;

--
-- Name: audit_logs_id_seq; Type: SEQUENCE; Schema: public; Owner: vpnportal
--

CREATE SEQUENCE public.audit_logs_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


ALTER SEQUENCE public.audit_logs_id_seq OWNER TO vpnportal;

--
-- Name: audit_logs_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: vpnportal
--

ALTER SEQUENCE public.audit_logs_id_seq OWNED BY public.audit_logs.id;


--
-- Name: dns_ingest_state; Type: TABLE; Schema: public; Owner: vpnportal
--

CREATE TABLE public.dns_ingest_state (
    id integer NOT NULL,
    inode text DEFAULT '0'::text NOT NULL,
    byte_offset bigint DEFAULT 0 NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT dns_ingest_state_id_check CHECK ((id = 1))
);


ALTER TABLE public.dns_ingest_state OWNER TO vpnportal;

--
-- Name: dns_query_logs; Type: TABLE; Schema: public; Owner: vpnportal
--

CREATE TABLE public.dns_query_logs (
    id bigint NOT NULL,
    user_id uuid,
    vpn_config_id uuid,
    common_name text,
    client_ip text NOT NULL,
    query_type text NOT NULL,
    domain text NOT NULL,
    queried_at timestamp with time zone NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL
);


ALTER TABLE public.dns_query_logs OWNER TO vpnportal;

--
-- Name: dns_query_logs_id_seq; Type: SEQUENCE; Schema: public; Owner: vpnportal
--

CREATE SEQUENCE public.dns_query_logs_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


ALTER SEQUENCE public.dns_query_logs_id_seq OWNER TO vpnportal;

--
-- Name: dns_query_logs_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: vpnportal
--

ALTER SEQUENCE public.dns_query_logs_id_seq OWNED BY public.dns_query_logs.id;


--
-- Name: invite_codes; Type: TABLE; Schema: public; Owner: vpnportal
--

CREATE TABLE public.invite_codes (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    code text NOT NULL,
    note text,
    max_uses integer DEFAULT 1 NOT NULL,
    used_count integer DEFAULT 0 NOT NULL,
    is_revoked boolean DEFAULT false NOT NULL,
    revoked_at timestamp with time zone,
    created_by_user_id uuid,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT invite_codes_max_uses_check CHECK ((max_uses >= 1)),
    CONSTRAINT invite_codes_used_count_check CHECK ((used_count >= 0))
);


ALTER TABLE public.invite_codes OWNER TO vpnportal;

--
-- Name: invite_redemptions; Type: TABLE; Schema: public; Owner: vpnportal
--

CREATE TABLE public.invite_redemptions (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    invite_code_id uuid NOT NULL,
    user_id uuid NOT NULL,
    redeemed_at timestamp with time zone DEFAULT now() NOT NULL
);


ALTER TABLE public.invite_redemptions OWNER TO vpnportal;

--
-- Name: traffic_samples; Type: TABLE; Schema: public; Owner: vpnportal
--

CREATE TABLE public.traffic_samples (
    id bigint NOT NULL,
    sampled_at timestamp with time zone DEFAULT now() NOT NULL,
    active_clients integer DEFAULT 0 NOT NULL,
    delta_rx bigint DEFAULT 0 NOT NULL,
    delta_tx bigint DEFAULT 0 NOT NULL,
    total_rx bigint DEFAULT 0 NOT NULL,
    total_tx bigint DEFAULT 0 NOT NULL
);


ALTER TABLE public.traffic_samples OWNER TO vpnportal;

--
-- Name: traffic_samples_id_seq; Type: SEQUENCE; Schema: public; Owner: vpnportal
--

CREATE SEQUENCE public.traffic_samples_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


ALTER SEQUENCE public.traffic_samples_id_seq OWNER TO vpnportal;

--
-- Name: traffic_samples_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: vpnportal
--

ALTER SEQUENCE public.traffic_samples_id_seq OWNED BY public.traffic_samples.id;


--
-- Name: users; Type: TABLE; Schema: public; Owner: vpnportal
--

CREATE TABLE public.users (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    firebase_uid text NOT NULL,
    email text NOT NULL,
    domain text NOT NULL,
    full_name text NOT NULL,
    photo_url text,
    role text DEFAULT 'user'::text NOT NULL,
    status text DEFAULT 'pending_invite'::text NOT NULL,
    ban_reason text,
    banned_at timestamp with time zone,
    authorized_at timestamp with time zone,
    invited_by_code_id uuid,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    last_login_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT users_role_check CHECK ((role = ANY (ARRAY['admin'::text, 'user'::text]))),
    CONSTRAINT users_status_check CHECK ((status = ANY (ARRAY['pending_invite'::text, 'authorized'::text, 'banned'::text])))
);


ALTER TABLE public.users OWNER TO vpnportal;

--
-- Name: vpn_configs; Type: TABLE; Schema: public; Owner: vpnportal
--

CREATE TABLE public.vpn_configs (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    user_id uuid NOT NULL,
    label text NOT NULL,
    common_name text NOT NULL,
    cert_serial text,
    ovpn_content text NOT NULL,
    status text DEFAULT 'active'::text NOT NULL,
    revoked_reason text,
    revoked_by_user_id uuid,
    created_by_user_id uuid,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    revoked_at timestamp with time zone,
    CONSTRAINT vpn_configs_status_check CHECK ((status = ANY (ARRAY['active'::text, 'revoked'::text])))
);


ALTER TABLE public.vpn_configs OWNER TO vpnportal;

--
-- Name: vpn_consumed_tokens; Type: TABLE; Schema: public; Owner: vpnportal
--

CREATE TABLE public.vpn_consumed_tokens (
    jti text NOT NULL,
    expires_at timestamp with time zone NOT NULL,
    consumed_at timestamp with time zone DEFAULT now() NOT NULL
);


ALTER TABLE public.vpn_consumed_tokens OWNER TO vpnportal;

--
-- Name: vpn_sessions; Type: TABLE; Schema: public; Owner: vpnportal
--

CREATE TABLE public.vpn_sessions (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    vpn_config_id uuid,
    common_name text NOT NULL,
    real_address text,
    virtual_address text,
    cipher text,
    connected_since timestamp with time zone NOT NULL,
    last_seen_at timestamp with time zone DEFAULT now() NOT NULL,
    disconnected_at timestamp with time zone,
    is_active boolean DEFAULT true NOT NULL,
    bytes_rx bigint DEFAULT 0 NOT NULL,
    bytes_tx bigint DEFAULT 0 NOT NULL
);


ALTER TABLE public.vpn_sessions OWNER TO vpnportal;

--
-- Name: audit_logs id; Type: DEFAULT; Schema: public; Owner: vpnportal
--

ALTER TABLE ONLY public.audit_logs ALTER COLUMN id SET DEFAULT nextval('public.audit_logs_id_seq'::regclass);


--
-- Name: dns_query_logs id; Type: DEFAULT; Schema: public; Owner: vpnportal
--

ALTER TABLE ONLY public.dns_query_logs ALTER COLUMN id SET DEFAULT nextval('public.dns_query_logs_id_seq'::regclass);


--
-- Name: traffic_samples id; Type: DEFAULT; Schema: public; Owner: vpnportal
--

ALTER TABLE ONLY public.traffic_samples ALTER COLUMN id SET DEFAULT nextval('public.traffic_samples_id_seq'::regclass);


--
-- Name: audit_logs audit_logs_pkey; Type: CONSTRAINT; Schema: public; Owner: vpnportal
--

ALTER TABLE ONLY public.audit_logs
    ADD CONSTRAINT audit_logs_pkey PRIMARY KEY (id);


--
-- Name: dns_ingest_state dns_ingest_state_pkey; Type: CONSTRAINT; Schema: public; Owner: vpnportal
--

ALTER TABLE ONLY public.dns_ingest_state
    ADD CONSTRAINT dns_ingest_state_pkey PRIMARY KEY (id);


--
-- Name: dns_query_logs dns_query_logs_pkey; Type: CONSTRAINT; Schema: public; Owner: vpnportal
--

ALTER TABLE ONLY public.dns_query_logs
    ADD CONSTRAINT dns_query_logs_pkey PRIMARY KEY (id);


--
-- Name: invite_codes invite_codes_code_key; Type: CONSTRAINT; Schema: public; Owner: vpnportal
--

ALTER TABLE ONLY public.invite_codes
    ADD CONSTRAINT invite_codes_code_key UNIQUE (code);


--
-- Name: invite_codes invite_codes_pkey; Type: CONSTRAINT; Schema: public; Owner: vpnportal
--

ALTER TABLE ONLY public.invite_codes
    ADD CONSTRAINT invite_codes_pkey PRIMARY KEY (id);


--
-- Name: invite_redemptions invite_redemptions_pkey; Type: CONSTRAINT; Schema: public; Owner: vpnportal
--

ALTER TABLE ONLY public.invite_redemptions
    ADD CONSTRAINT invite_redemptions_pkey PRIMARY KEY (id);


--
-- Name: invite_redemptions invite_redemptions_user_id_key; Type: CONSTRAINT; Schema: public; Owner: vpnportal
--

ALTER TABLE ONLY public.invite_redemptions
    ADD CONSTRAINT invite_redemptions_user_id_key UNIQUE (user_id);


--
-- Name: traffic_samples traffic_samples_pkey; Type: CONSTRAINT; Schema: public; Owner: vpnportal
--

ALTER TABLE ONLY public.traffic_samples
    ADD CONSTRAINT traffic_samples_pkey PRIMARY KEY (id);


--
-- Name: users users_email_key; Type: CONSTRAINT; Schema: public; Owner: vpnportal
--

ALTER TABLE ONLY public.users
    ADD CONSTRAINT users_email_key UNIQUE (email);


--
-- Name: users users_firebase_uid_key; Type: CONSTRAINT; Schema: public; Owner: vpnportal
--

ALTER TABLE ONLY public.users
    ADD CONSTRAINT users_firebase_uid_key UNIQUE (firebase_uid);


--
-- Name: users users_pkey; Type: CONSTRAINT; Schema: public; Owner: vpnportal
--

ALTER TABLE ONLY public.users
    ADD CONSTRAINT users_pkey PRIMARY KEY (id);


--
-- Name: vpn_configs vpn_configs_common_name_key; Type: CONSTRAINT; Schema: public; Owner: vpnportal
--

ALTER TABLE ONLY public.vpn_configs
    ADD CONSTRAINT vpn_configs_common_name_key UNIQUE (common_name);


--
-- Name: vpn_configs vpn_configs_pkey; Type: CONSTRAINT; Schema: public; Owner: vpnportal
--

ALTER TABLE ONLY public.vpn_configs
    ADD CONSTRAINT vpn_configs_pkey PRIMARY KEY (id);


--
-- Name: vpn_consumed_tokens vpn_consumed_tokens_pkey; Type: CONSTRAINT; Schema: public; Owner: vpnportal
--

ALTER TABLE ONLY public.vpn_consumed_tokens
    ADD CONSTRAINT vpn_consumed_tokens_pkey PRIMARY KEY (jti);


--
-- Name: vpn_sessions vpn_sessions_common_name_connected_since_key; Type: CONSTRAINT; Schema: public; Owner: vpnportal
--

ALTER TABLE ONLY public.vpn_sessions
    ADD CONSTRAINT vpn_sessions_common_name_connected_since_key UNIQUE (common_name, connected_since);


--
-- Name: vpn_sessions vpn_sessions_pkey; Type: CONSTRAINT; Schema: public; Owner: vpnportal
--

ALTER TABLE ONLY public.vpn_sessions
    ADD CONSTRAINT vpn_sessions_pkey PRIMARY KEY (id);


--
-- Name: idx_audit_logs_created_at; Type: INDEX; Schema: public; Owner: vpnportal
--

CREATE INDEX idx_audit_logs_created_at ON public.audit_logs USING btree (created_at DESC);


--
-- Name: idx_dns_query_logs_queried_at; Type: INDEX; Schema: public; Owner: vpnportal
--

CREATE INDEX idx_dns_query_logs_queried_at ON public.dns_query_logs USING btree (queried_at DESC);


--
-- Name: idx_dns_query_logs_user_domain; Type: INDEX; Schema: public; Owner: vpnportal
--

CREATE INDEX idx_dns_query_logs_user_domain ON public.dns_query_logs USING btree (user_id, domain);


--
-- Name: idx_dns_query_logs_user_time; Type: INDEX; Schema: public; Owner: vpnportal
--

CREATE INDEX idx_dns_query_logs_user_time ON public.dns_query_logs USING btree (user_id, queried_at DESC);


--
-- Name: idx_traffic_samples_time; Type: INDEX; Schema: public; Owner: vpnportal
--

CREATE INDEX idx_traffic_samples_time ON public.traffic_samples USING btree (sampled_at DESC);


--
-- Name: idx_vpn_configs_user_status; Type: INDEX; Schema: public; Owner: vpnportal
--

CREATE INDEX idx_vpn_configs_user_status ON public.vpn_configs USING btree (user_id, status);


--
-- Name: idx_vpn_consumed_tokens_exp; Type: INDEX; Schema: public; Owner: vpnportal
--

CREATE INDEX idx_vpn_consumed_tokens_exp ON public.vpn_consumed_tokens USING btree (expires_at);


--
-- Name: idx_vpn_sessions_active; Type: INDEX; Schema: public; Owner: vpnportal
--

CREATE INDEX idx_vpn_sessions_active ON public.vpn_sessions USING btree (is_active, common_name);


--
-- Name: idx_vpn_sessions_config; Type: INDEX; Schema: public; Owner: vpnportal
--

CREATE INDEX idx_vpn_sessions_config ON public.vpn_sessions USING btree (vpn_config_id);


--
-- Name: audit_logs audit_logs_actor_user_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: vpnportal
--

ALTER TABLE ONLY public.audit_logs
    ADD CONSTRAINT audit_logs_actor_user_id_fkey FOREIGN KEY (actor_user_id) REFERENCES public.users(id) ON DELETE SET NULL;


--
-- Name: dns_query_logs dns_query_logs_user_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: vpnportal
--

ALTER TABLE ONLY public.dns_query_logs
    ADD CONSTRAINT dns_query_logs_user_id_fkey FOREIGN KEY (user_id) REFERENCES public.users(id) ON DELETE CASCADE;


--
-- Name: dns_query_logs dns_query_logs_vpn_config_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: vpnportal
--

ALTER TABLE ONLY public.dns_query_logs
    ADD CONSTRAINT dns_query_logs_vpn_config_id_fkey FOREIGN KEY (vpn_config_id) REFERENCES public.vpn_configs(id) ON DELETE SET NULL;


--
-- Name: invite_redemptions invite_redemptions_invite_code_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: vpnportal
--

ALTER TABLE ONLY public.invite_redemptions
    ADD CONSTRAINT invite_redemptions_invite_code_id_fkey FOREIGN KEY (invite_code_id) REFERENCES public.invite_codes(id) ON DELETE CASCADE;


--
-- Name: invite_redemptions invite_redemptions_user_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: vpnportal
--

ALTER TABLE ONLY public.invite_redemptions
    ADD CONSTRAINT invite_redemptions_user_id_fkey FOREIGN KEY (user_id) REFERENCES public.users(id) ON DELETE CASCADE;


--
-- Name: users users_invited_by_code_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: vpnportal
--

ALTER TABLE ONLY public.users
    ADD CONSTRAINT users_invited_by_code_id_fkey FOREIGN KEY (invited_by_code_id) REFERENCES public.invite_codes(id) ON DELETE SET NULL;


--
-- Name: vpn_configs vpn_configs_created_by_user_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: vpnportal
--

ALTER TABLE ONLY public.vpn_configs
    ADD CONSTRAINT vpn_configs_created_by_user_id_fkey FOREIGN KEY (created_by_user_id) REFERENCES public.users(id) ON DELETE SET NULL;


--
-- Name: vpn_configs vpn_configs_revoked_by_user_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: vpnportal
--

ALTER TABLE ONLY public.vpn_configs
    ADD CONSTRAINT vpn_configs_revoked_by_user_id_fkey FOREIGN KEY (revoked_by_user_id) REFERENCES public.users(id) ON DELETE SET NULL;


--
-- Name: vpn_configs vpn_configs_user_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: vpnportal
--

ALTER TABLE ONLY public.vpn_configs
    ADD CONSTRAINT vpn_configs_user_id_fkey FOREIGN KEY (user_id) REFERENCES public.users(id) ON DELETE CASCADE;


--
-- Name: vpn_sessions vpn_sessions_vpn_config_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: vpnportal
--

ALTER TABLE ONLY public.vpn_sessions
    ADD CONSTRAINT vpn_sessions_vpn_config_id_fkey FOREIGN KEY (vpn_config_id) REFERENCES public.vpn_configs(id) ON DELETE SET NULL;


--
-- Name: raspi_uptime_checks; Type: TABLE; Schema: public; Owner: vpnportal
--

CREATE TABLE public.raspi_uptime_checks (
    id bigint NOT NULL,
    checked_at timestamp with time zone DEFAULT now() NOT NULL,
    is_up boolean NOT NULL,
    latency_ms real,
    target_ip text,
    error text
);


ALTER TABLE public.raspi_uptime_checks OWNER TO vpnportal;

CREATE SEQUENCE public.raspi_uptime_checks_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


ALTER SEQUENCE public.raspi_uptime_checks_id_seq OWNER TO vpnportal;

ALTER SEQUENCE public.raspi_uptime_checks_id_seq OWNED BY public.raspi_uptime_checks.id;

ALTER TABLE ONLY public.raspi_uptime_checks ALTER COLUMN id SET DEFAULT nextval('public.raspi_uptime_checks_id_seq'::regclass);

ALTER TABLE ONLY public.raspi_uptime_checks
    ADD CONSTRAINT raspi_uptime_checks_pkey PRIMARY KEY (id);

CREATE INDEX idx_raspi_uptime_checks_time ON public.raspi_uptime_checks USING btree (checked_at DESC);


--
-- PostgreSQL database dump complete
--
