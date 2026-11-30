# frozen_string_literal: true

# Gatekeeper: invite links for the arcade, standard library only.
#
# Caddy asks GET /auth before serving anything (forward_auth). An invite link,
# /join/<token>, sets a signed cookie for that invitee; /auth lets requests with a
# valid cookie through and logs who played what to /data/access.log (JSON lines).
#
# Invites live in /data/invites.yml (bin/invite, bin/revoke). Revoking or re-issuing
# an invite changes its token, which invalidates every cookie signed with it.
#
#   GET /auth          200 or 403 (Caddy calls this for every request)
#   GET /join/<token>  sets the cookie and redirects to /
#   GET /gate/me       {"name": "grandma"} for games that want to know who's playing
#   GET /gate/people   {"people": ["grandma", …]}: everyone invited, for "invite only" pickers
#   GET /gate/token    {"name", "token", "expires"}: a short-lived token the game passes to
#                      Nakama's authenticateCustom (checked by nakama/modules/arcade.js)

require "socket"
require "openssl"
require "json"
require "yaml"
require "time"
require "date"
require "uri"

DATA     = ENV.fetch("GATE_DATA", "/data")
INVITES  = File.join(DATA, "invites.yml")
LOG      = File.join(DATA, "access.log")
SECRET   = ENV["GATE_SECRET"].to_s
OPEN     = ENV["GATE"].to_s.downcase == "off"
CONTACT  = ENV["GATE_CONTACT"].to_s.strip
PORT     = Integer(ENV.fetch("PORT", "9292"))
COOKIE   = "arcade_invite"
MAX_AGE  = 400 * 24 * 3600  # browsers cap cookies at 400 days
TOKEN_TTL = 300  # seconds; only needs to last until the game signs in to Nakama
LOG_GAP  = Integer(ENV.fetch("GATE_LOG_GAP", "600")) # seconds between repeat log lines

abort "GATE_SECRET is not set" if SECRET.length < 16 && !OPEN

# ---------------------------------------------------------------- invites

class Invites
  def initialize(path)
    @path = path
    @mtime = nil
    @by_name = {}
    @by_token = {}
    @lock = Mutex.new
  end

  def name_for_token(token) = (reload; @by_token[token])
  def names                 = (reload; @by_name.keys.sort)
  def token_for(name)       = (reload; @by_name[name])

  private

  def reload
    @lock.synchronize do
      mtime = File.mtime(@path) rescue nil
      return if mtime == @mtime

      raw = (mtime && YAML.safe_load_file(@path, permitted_classes: [Date, Time])) || {}
      @by_name = raw.to_h { |name, v| [name.to_s, v.is_a?(Hash) ? v["token"].to_s : v.to_s] }
                    .reject { |_, t| t.empty? }
      @by_token = @by_name.invert
      @mtime = mtime
    rescue => e
      warn "can't read #{@path}: #{e.message}"  # keep the last good copy
    end
  end
end

INVITE_LIST = Invites.new(INVITES)

def sign(name, token) = OpenSSL::HMAC.hexdigest("SHA256", SECRET, "#{name}\n#{token}")

def cookie_value(name, token) = "#{name}.#{sign(name, token)}"

# Proof for Nakama that this invitee is signed in here. Same secret, different message.
def nakama_token(name)
  expires = Time.now.to_i + TOKEN_TTL
  sig = OpenSSL::HMAC.hexdigest("SHA256", SECRET, "nakama\n#{name}\n#{expires}")
  ["v1.#{name}.#{expires}.#{sig}", expires]
end

# The invitee a request's cookie belongs to, or nil (missing, forged, revoked).
def invitee(headers)
  raw = headers["cookie"].to_s.split(/;\s*/).map { |c| c.split("=", 2) }.to_h[COOKIE]
  name, sig = raw.to_s.split(".", 2)
  return nil unless name && sig && sig.length == 64

  token = INVITE_LIST.token_for(name) or return nil
  OpenSSL.fixed_length_secure_compare(sig, sign(name, token)) ? name : nil
rescue ArgumentError
  nil
end

# ---------------------------------------------------------------- access log

LOG_LOCK = Mutex.new
LAST_LOGGED = {}

def device(ua)
  case ua.to_s
  when /iPad/ then "iPad"
  when /iPhone/ then "iPhone"
  when /Android/ then "Android"
  when /Macintosh/ then "Mac"   # iPadOS Safari also claims Macintosh; can't tell them apart
  when /Windows/ then "Windows"
  when /CrOS/ then "Chromebook"
  when /Linux/ then "Linux"
  else "other"
  end
end

# Logs one line per (who, event, game) per LOG_GAP seconds, so a session reads as
# "grandma played benji-and-luna" rather than one line per sprite.
def log_access(event, who:, ip:, ua: nil, game: nil, dedupe: true)
  key = [who || ip, event, game]
  now = Time.now
  LOG_LOCK.synchronize do
    return if dedupe && LAST_LOGGED[key] && now - LAST_LOGGED[key] < LOG_GAP

    LAST_LOGGED[key] = now
    line = { at: now.utc.iso8601, event: event, who: who, game: game, ip: ip, device: device(ua) }.compact
    File.open(LOG, "a") { |f| f.puts(JSON.generate(line)) }
  end
rescue => e
  warn "can't write #{LOG}: #{e.message}"
end

# ---------------------------------------------------------------- pages

def page(title, body)
  <<~HTML
    <!DOCTYPE html>
    <html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
    <title>#{title}</title>
    <style>body{font-family:system-ui,sans-serif;background:#1b1b2f;color:#f4f4f8;max-width:28rem;margin:4rem auto;padding:0 1rem;line-height:1.5}h1{font-size:2rem}</style>
    </head><body><h1>#{title}</h1>#{body}</body></html>
  HTML
end

def ask_for_link
  who = CONTACT.empty? ? "whoever runs this arcade" : CONTACT.gsub(/[<>&"]/, "")
  page("Arcade", "<p>This arcade is invite-only.</p><p>Ask #{who} for an invite link, then open it on this device.</p>")
end

# ---------------------------------------------------------------- routes

Response = Struct.new(:status, :headers, :body)

def respond(status, body = "", type: "text/plain; charset=utf-8", headers: {})
  Response.new(status, { "Content-Type" => type }.merge(headers), body)
end

def client_ip(h) = h["x-forwarded-for"].to_s.split(",").first&.strip || h["x-real-ip"] || "?"

# A page load (not an asset): what we log as a visit.
def document?(h, path)
  dest = h["sec-fetch-dest"]
  dest ? dest == "document" : (path.end_with?("/") || path.end_with?(".html"))
end

def route(path, h)
  ip = client_ip(h)
  ua = h["user-agent"]

  case path
  when "/auth"
    uri  = URI.decode_www_form_component(h["x-forwarded-uri"].to_s.split("?").first.to_s)
    who  = invitee(h)
    game = uri.split("/").reject(&:empty?).first

    if who || OPEN
      if uri.start_with?("/ws")
        log_access("online", who: who, ip: ip, ua: ua)
      elsif document?(h, uri) && !game.to_s.start_with?("_")
        game ? log_access("play", who: who, ip: ip, ua: ua, game: game) : log_access("menu", who: who, ip: ip, ua: ua)
      end
      respond(200, "", headers: who ? { "X-Arcade-Player" => who } : {})
    elsif document?(h, uri)
      log_access("denied", who: nil, ip: ip, ua: ua, game: game)
      respond(403, ask_for_link, type: "text/html; charset=utf-8")
    else
      respond(403, "invite required")
    end

  when %r{\A/join/([A-Za-z0-9_-]+)/?\z}
    token = Regexp.last_match(1)
    if (name = INVITE_LIST.name_for_token(token))
      log_access("join", who: name, ip: ip, ua: ua, dedupe: false)
      secure = h["x-forwarded-proto"] == "https" ? "; Secure" : ""
      cookie = "#{COOKIE}=#{cookie_value(name, token)}; Path=/; Max-Age=#{MAX_AGE}; HttpOnly; SameSite=Lax#{secure}"
      respond(302, "", headers: { "Location" => "/", "Set-Cookie" => cookie, "Cache-Control" => "no-store" })
    else
      log_access("bad-link", who: nil, ip: ip, ua: ua)
      respond(403, page("Arcade", "<p>That invite link doesn't work anymore.</p><p>Ask for a new one.</p>"),
              type: "text/html; charset=utf-8")
    end

  when "/gate/me"
    who = invitee(h)
    who ? respond(200, JSON.generate(name: who), type: "application/json") : respond(401, "{}", type: "application/json")

  when "/gate/people"
    return respond(401, "{}", type: "application/json") unless invitee(h)

    respond(200, JSON.generate(people: INVITE_LIST.names), type: "application/json")

  when "/gate/token"
    who = invitee(h)
    return respond(401, "{}", type: "application/json") unless who

    token, expires = nakama_token(who)
    respond(200, JSON.generate(name: who, token: token, expires: expires),
            type: "application/json", headers: { "Cache-Control" => "no-store" })

  else
    respond(404, "not found")
  end
end

# ---------------------------------------------------------------- tiny HTTP server
# Only Caddy talks to this, with simple GETs, so: one request per connection, no bodies.

REASONS = { 200 => "OK", 302 => "Found", 400 => "Bad Request", 401 => "Unauthorized", 403 => "Forbidden", 404 => "Not Found" }.freeze

def handle(sock)
  return unless sock.wait_readable(5)

  request_line = sock.gets("\r\n", 8192).to_s
  method, target = request_line.split(" ", 3)
  headers = {}
  while (line = sock.gets("\r\n", 8192)) && line != "\r\n"
    k, v = line.split(":", 2)
    headers[k.strip.downcase] = v.to_s.strip if v
  end

  res = method && target ? route(target.split("?").first, headers) : respond(400)
  body = res.body.to_s.b
  head = res.headers.merge("Content-Length" => body.bytesize.to_s, "Connection" => "close")
  sock.write("HTTP/1.1 #{res.status} #{REASONS.fetch(res.status, 'OK')}\r\n",
             head.map { |k, v| "#{k}: #{v}\r\n" }.join, "\r\n", method == "HEAD" ? "" : body)
rescue => e
  warn "#{e.class}: #{e.message}"
ensure
  sock.close rescue nil
end

$stdout.sync = $stderr.sync = true
server = TCPServer.new("0.0.0.0", PORT)
puts "gatekeeper on :#{PORT}#{' (GATE=off: everyone allowed, still logging)' if OPEN}"
loop { Thread.new(server.accept) { |s| handle(s) } }
