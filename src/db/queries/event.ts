import driver from "../driver";
import {
  Event,
  Section,
  Bracket,
  EventDetails,
  TEventCard,
  EventType,
  Role,
  CombinedSectionPayload,
} from "../../types/event";
import {
  Video,
  BattleVideo,
  FreestyleVideo,
  ChoreographyVideo,
  ClassVideo,
  OtherVideo,
} from "../../types/video";
import { UserSearchItem } from "../../types/user";
import { City } from "../../types/city";
import {
  getCountry,
  isValidCountryCode,
  normalizeCountryCode,
} from "@/lib/utils/countries";
import {
  getNeo4jRoleFormats,
  isValidRole,
  AVAILABLE_ROLES,
} from "@/lib/utils/roles";
import { EventDate } from "../../types/event";
import {
  normalizeStyleNames,
  resolveCanonicalStyleName,
} from "@/lib/utils/style-utils";
import { format } from "date-fns";
import { getUserByUsername } from "./user";
import { getOrCreateSuperAdminUser } from "@/lib/utils/admin-user";
import { AUTH_LEVELS } from "@/lib/utils/auth-constants";
import {
  formatCityDisplayLabel,
  isSentinelCityId,
} from "@/lib/utils/city-display";
import { enrichUsersWithCardData } from "./user-cards";
import { Image } from "../../types/image";
import { type Record as Neo4jRecord, int } from "neo4j-driver";
import { generateCitySlug } from "@/lib/utils/city-slug";
import { prisma } from "@/lib/primsa";
import { VideoFilters } from "@/types/video-filter";
import { requireCityFromPostgres } from "@/db/queries/city";

/**
 * Helper functions to translate between frontend types and backend Neo4j labels
 * This prevents label conflicts (e.g., Battle can be Event, Section, or Video type)
 */

// Event type label translation
export function getEventTypeLabel(eventType?: EventType): string | null {
  if (!eventType) return null;
  const labelMap: Record<EventType, string> = {
    Battle: "BattleEvent",
    Competition: "CompetitionEvent",
    Class: "ClassEvent",
    Workshop: "WorkshopEvent",
    Session: "SessionEvent",
    Party: "PartyEvent",
    Festival: "FestivalEvent",
    Performance: "PerformanceEvent",
    Other: "OtherEvent",
  };
  return labelMap[eventType] || null;
}

export function getEventTypeFromLabel(label: string): EventType | null {
  const reverseMap: Record<string, EventType> = {
    BattleEvent: "Battle",
    CompetitionEvent: "Competition",
    ClassEvent: "Class",
    WorkshopEvent: "Workshop",
    SessionEvent: "Session",
    PartyEvent: "Party",
    FestivalEvent: "Festival",
    PerformanceEvent: "Performance",
  };
  return reverseMap[label] || null;
}

// Section type label translation
export function getSectionTypeLabel(
  sectionType:
    | "Battle"
    | "Competition"
    | "Performance"
    | "Exhibition"
    | "Showcase"
    | "Class"
    | "Session"
    | "Party"
    | "Other"
): string | null {
  if (!sectionType) return null;
  const labelMap: Record<string, string> = {
    Battle: "BattleSection",
    Competition: "CompetitionSection",
    Performance: "PerformanceSection",
    Exhibition: "ExhibitionSection",
    Showcase: "ShowcaseSection",
    Class: "ClassSection",
    Session: "SessionSection",
    Party: "PartySection",
    Other: "OtherSection",
  };
  return labelMap[sectionType] || null;
}

export function getSectionTypeFromLabel(label: string): string | null {
  const reverseMap: Record<string, string> = {
    BattleSection: "Battle",
    CompetitionSection: "Competition",
    PerformanceSection: "Performance",
    ExhibitionSection: "Exhibition",
    ShowcaseSection: "Showcase",
    ClassSection: "Class",
    SessionSection: "Session",
    PartySection: "Party",
    OtherSection: "Other",
  };
  return reverseMap[label] || null;
}

// Video type label translation
export function getVideoTypeLabel(
  videoType:
    | "battle"
    | "freestyle"
    | "choreography"
    | "class"
    | "trailer"
    | "other"
): string {
  const labelMap: Record<string, string> = {
    battle: "BattleVideo",
    freestyle: "FreestyleVideo",
    choreography: "ChoreographyVideo",
    class: "ClassVideo",
    trailer: "TrailerVideo",
    other: "OtherVideo",
  };
  return labelMap[videoType] || "FreestyleVideo";
}

export function getVideoTypeFromLabel(
  label: string
): "battle" | "freestyle" | "choreography" | "class" | "trailer" | "other" {
  const reverseMap: Record<
    string,
    "battle" | "freestyle" | "choreography" | "class" | "trailer" | "other"
  > = {
    BattleVideo: "battle",
    FreestyleVideo: "freestyle",
    ChoreographyVideo: "choreography",
    ClassVideo: "class",
    TrailerVideo: "trailer",
    OtherVideo: "other",
  };
  return reverseMap[label] || "freestyle";
}

// Get all possible section type labels for removal
export function getAllSectionTypeLabels(): string[] {
  return [
    "BattleSection",
    "CompetitionSection",
    "PerformanceSection",
    "ExhibitionSection",
    "ShowcaseSection",
    "ClassSection",
    "SessionSection",
    "PartySection",
    "OtherSection",
  ];
}

// Get all possible event type labels for removal
export function getAllEventTypeLabels(): string[] {
  return [
    "BattleEvent",
    "CompetitionEvent",
    "ClassEvent",
    "WorkshopEvent",
    "SessionEvent",
    "PartyEvent",
    "FestivalEvent",
    "PerformanceEvent",
  ];
}

// Get all possible video type labels for removal
export function getAllVideoTypeLabels(): string[] {
  return [
    "BattleVideo",
    "FreestyleVideo",
    "ChoreographyVideo",
    "ClassVideo",
    "TrailerVideo",
    "OtherVideo",
  ];
}

interface BracketVideoRecord {
  sectionId: string;
  bracketId: string;
  videos: Video[];
}

interface BracketVideoUserRecord {
  sectionId: string;
  bracketId: string;
  videoId: string;
  videoType: string;
  taggedWinners?: UserSearchItem[];
  taggedDancers?: UserSearchItem[];
  taggedChoreographers?: UserSearchItem[];
  taggedTeachers?: UserSearchItem[];
}

// Neo4j result record type
type Neo4jResultRecord = Neo4jRecord;

// Search params interface
interface SearchParams {
  keyword?: string;
  userId?: string;
}

/**
 * Unified function to get any event by ID
 * Works for all event types (Competition, Workshop, Session, etc.)
 * @param id - Event ID
 * @param userId - Optional user ID for authorization check
 * @param authLevel - Optional auth level for authorization check
 */
export const getEvent = async (
  id: string,
  userId?: string,
  authLevel?: number
): Promise<Event | null> => {
  const session = driver.session();

  // Always check if event exists first
  const existenceCheck = await session.run(
    `
    MATCH (e:Event {id: $id})
    RETURN e IS NOT NULL as exists
    `,
    { id }
  );

  if (
    existenceCheck.records.length === 0 ||
    !existenceCheck.records[0].get("exists")
  ) {
    await session.close();
    return null;
  }

  // Check if event is hidden and user is not authorized
  if (userId !== undefined) {
    // User is authenticated - check if they have access to hidden events
    const isModOrAdmin =
      authLevel !== undefined && authLevel >= AUTH_LEVELS.MODERATOR;

    console.log(`🔍 [getEvent] Auth check for event ${id}:`, {
      userId,
      authLevel,
      isModOrAdmin,
    });

    const accessCheck = await session.run(
      `
      MATCH (e:Event {id: $id})
      OPTIONAL MATCH (creator:User {id: $userId})-[:CREATED]->(e)
      OPTIONAL MATCH (teamMember:User {id: $userId})-[:TEAM_MEMBER]->(e)
      WITH e,
           (e.status = 'visible' OR e.status IS NULL) as isVisible,
           (creator IS NOT NULL) as isCreator,
           (teamMember IS NOT NULL) as isTeamMember
      RETURN e.status as eventStatus,
             isVisible,
             isCreator,
             isTeamMember,
             $isModOrAdmin as isModOrAdmin
      `,
      { id, userId, isModOrAdmin }
    );

    if (accessCheck.records.length > 0) {
      const record = accessCheck.records[0];
      const eventStatus = record.get("eventStatus");
      const isVisible = record.get("isVisible");
      const isCreator = record.get("isCreator");
      const isTeamMember = record.get("isTeamMember");
      const isModOrAdmin = record.get("isModOrAdmin");

      console.log(`🔍 [getEvent] Access check results:`, {
        eventStatus,
        isVisible,
        isCreator,
        isTeamMember,
        isModOrAdmin,
      });

      // If event is hidden and user is not authorized, return null
      if (!isVisible && !isCreator && !isTeamMember && !isModOrAdmin) {
        console.log(
          `❌ [getEvent] Access denied - event is hidden and user is not authorized`
        );
        await session.close();
        return null;
      }

      console.log(`✅ [getEvent] Access granted`);
    }
  } else {
    // No user ID - only return visible events (for static generation)
    console.log(`🔍 [getEvent] No user context - checking visibility only`);

    const visibilityCheck = await session.run(
      `
      MATCH (e:Event {id: $id})
      RETURN e.status as eventStatus, (e.status = 'visible' OR e.status IS NULL) as isVisible
      `,
      { id }
    );

    if (visibilityCheck.records.length > 0) {
      const eventStatus = visibilityCheck.records[0].get("eventStatus");
      const isVisible = visibilityCheck.records[0].get("isVisible");

      console.log(`🔍 [getEvent] Visibility check:`, {
        eventStatus,
        isVisible,
      });

      if (!isVisible) {
        // Event is hidden and no user context - return null for static generation
        console.log(`❌ [getEvent] Event is hidden and no user context`);
        await session.close();
        return null;
      }
    }
  }

  // Get main event data - matches any Event node regardless of type labels
  const eventResult = await session.run(
    `
    MATCH (e:Event {id: $id})
    OPTIONAL MATCH (e)-[:IN]->(c:City)
    OPTIONAL MATCH (poster:Image)-[:POSTER_OF]->(e)
    OPTIONAL MATCH (originalPoster:Image)-[:ORIGINAL_POSTER_OF]->(e)
    OPTIONAL MATCH (creator:User)-[:CREATED]->(e)
    
    WITH e, c, poster, originalPoster, creator,
         [label IN labels(e) WHERE label IN ['BattleEvent', 'CompetitionEvent', 'ClassEvent', 'WorkshopEvent', 'SessionEvent', 'PartyEvent', 'FestivalEvent', 'PerformanceEvent']] as eventTypeLabels
    
    RETURN e {
      id: e.id,
      createdAt: e.createdAt,
      updatedAt: e.updatedAt,
      title: e.title,
      description: e.description,
      location: e.location,
      cost: e.cost,
      prize: e.prize,
      startDate: e.startDate,
      dates: e.dates,
      schedule: e.schedule,
      status: COALESCE(e.status, 'visible'),
      website: e.website,
      instagram: e.instagram,
      youtube: e.youtube,
      facebook: e.facebook,
      creatorId: creator.id
    } as event,
    CASE 
      WHEN size(eventTypeLabels) > 0 THEN 
        CASE eventTypeLabels[0]
          WHEN 'BattleEvent' THEN 'Battle'
          WHEN 'CompetitionEvent' THEN 'Competition'
          WHEN 'ClassEvent' THEN 'Class'
          WHEN 'WorkshopEvent' THEN 'Workshop'
          WHEN 'SessionEvent' THEN 'Session'
          WHEN 'PartyEvent' THEN 'Party'
          WHEN 'FestivalEvent' THEN 'Festival'
          WHEN 'PerformanceEvent' THEN 'Performance'
          ELSE null
        END
      ELSE null 
    END as eventType,
    poster {
      id: poster.id,
      title: poster.title,
      url: poster.url
    } as poster,
    originalPoster {
      id: originalPoster.id,
      title: originalPoster.title,
      url: originalPoster.url
    } as originalPoster,
    c {
      id: c.id,
      name: c.name,
      countryCode: c.countryCode,
      region: c.region,
      timezone: c.timezone
    } as city
  `,
    { id }
  );

  // Get roles (exclude TEAM_MEMBER - team members are shown separately)
  const validRoleFormats = getNeo4jRoleFormats().filter(
    (role) => role !== "TEAM_MEMBER"
  );
  const rolesResult = await session.run(
    `
    MATCH (e:Event {id: $id})<-[roleRel]-(user:User)
    WHERE type(roleRel) IN $validRoles
    RETURN collect({
      id: type(roleRel),
      title: type(roleRel),
      user: user {
        id: user.id,
        displayName: user.displayName,
        username: user.username,
        avatar: user.avatar,
        image: user.image
      }
    }) as roles
  `,
    { id, validRoles: validRoleFormats }
  );

  // Get sections with video and bracket counts
  const sectionsResult = await session.run(
    `
    MATCH (e:Event {id: $id})<-[:IN]-(s:Section)
    OPTIONAL MATCH (s)<-[:POSTER_OF]-(poster:Image)
    
    WITH s, poster,
         [label IN labels(s) WHERE label IN ['BattleSection', 'CompetitionSection', 'PerformanceSection', 'ExhibitionSection', 'ShowcaseSection', 'ClassSection', 'SessionSection', 'PartySection', 'OtherSection']] as sectionTypeLabels
    ORDER BY COALESCE(s.position, 999999) ASC
    
    WITH s, poster, sectionTypeLabels
    OPTIONAL MATCH (s)<-[:IN]-(v:Video)
    WHERE NOT EXISTS {
      MATCH (s)<-[:IN]-(b:Bracket)<-[:IN]-(v)
    }
    WITH s, poster, sectionTypeLabels, v
    ORDER BY COALESCE(s.position, 999999) ASC, COALESCE(v.position, 999999) ASC
    
    WITH s, poster, sectionTypeLabels, collect(DISTINCT v) as videos
    OPTIONAL MATCH (s)<-[:IN]-(b:Bracket)
    WITH s, poster, sectionTypeLabels, videos, b
    ORDER BY COALESCE(s.position, 999999) ASC, COALESCE(b.position, 999999) ASC
    
    WITH s, poster, sectionTypeLabels, videos, collect(DISTINCT b) as brackets
    ORDER BY COALESCE(s.position, 999999) ASC
    
    RETURN collect({
      id: s.id,
      title: s.title,
      description: s.description,
      sectionType: CASE 
        WHEN size(sectionTypeLabels) > 0 THEN 
          CASE sectionTypeLabels[0]
            WHEN 'BattleSection' THEN 'Battle'
            WHEN 'CompetitionSection' THEN 'Competition'
            WHEN 'PerformanceSection' THEN 'Performance'
            WHEN 'ExhibitionSection' THEN 'Exhibition'
            WHEN 'ShowcaseSection' THEN 'Showcase'
            WHEN 'ClassSection' THEN 'Class'
            WHEN 'SessionSection' THEN 'Session'
            WHEN 'PartySection' THEN 'Party'
            WHEN 'OtherSection' THEN 'Other'
            ELSE null
          END
        ELSE null 
      END,
      hasBrackets: size(brackets) > 0,
      bgColor: s.bgColor,
      date: s.date,
      startTime: s.startTime,
      endTime: s.endTime,
      poster: CASE WHEN poster IS NOT NULL THEN {
        id: poster.id,
        title: poster.title,
        url: poster.url,
        type: "poster"
      } ELSE null END,
      videos: [v in videos WHERE v IS NOT NULL | {
        id: v.id,
        title: v.title,
        src: v.src,
        srcType: v.srcType,
        type: CASE 
          WHEN 'BattleVideo' IN labels(v) THEN 'battle'
          WHEN 'FreestyleVideo' IN labels(v) THEN 'freestyle'
          WHEN 'ChoreographyVideo' IN labels(v) THEN 'choreography'
          WHEN 'ClassVideo' IN labels(v) THEN 'class'
          WHEN 'TrailerVideo' IN labels(v) THEN 'trailer'
          WHEN 'OtherVideo' IN labels(v) THEN 'other'
          ELSE 'battle'
        END,
        taggedUsers: []
      }],
      brackets: [b in brackets WHERE b IS NOT NULL | {
        id: b.id,
        title: b.title,
        videos: []
      }]
    }) as sections
  `,
    { id }
  );

  // Get bracket videos separately
  const bracketVideosResult = await session.run(
    `
    MATCH (e:Event {id: $id})<-[:IN]-(s:Section)<-[:IN]-(b:Bracket)<-[:IN]-(v:Video)
    WITH s, b, v
    ORDER BY COALESCE(s.position, 999999) ASC, COALESCE(b.position, 999999) ASC, COALESCE(v.position, 999999) ASC
    RETURN s.id as sectionId, b.id as bracketId, collect({
      id: v.id,
      title: v.title,
      src: v.src,
      srcType: v.srcType,
      type: CASE 
        WHEN 'BattleVideo' IN labels(v) THEN 'battle'
        WHEN 'FreestyleVideo' IN labels(v) THEN 'freestyle'
        WHEN 'ChoreographyVideo' IN labels(v) THEN 'choreography'
        WHEN 'ClassVideo' IN labels(v) THEN 'class'
        WHEN 'TrailerVideo' IN labels(v) THEN 'trailer'
        WHEN 'OtherVideo' IN labels(v) THEN 'other'
        ELSE 'battle'
      END
    }) as videos
  `,
    { id }
  );

  // Get tagged users for bracket videos using relationship types
  const bracketVideoUsersResult = await session.run(
    `
    MATCH (e:Event {id: $id})<-[:IN]-(s:Section)<-[:IN]-(b:Bracket)<-[:IN]-(v:Video)
    OPTIONAL MATCH (v)<-[:WINNER]-(winner:User)
    OPTIONAL MATCH (v)<-[:DANCER]-(dancer:User)
    OPTIONAL MATCH (v)<-[:CHOREOGRAPHER]-(choreographer:User)
    OPTIONAL MATCH (v)<-[:TEACHER]-(teacher:User)
    WITH s, b, v, 
         collect(DISTINCT {
           id: winner.id,
           displayName: winner.displayName,
           username: winner.username,
           avatar: winner.avatar,
           image: winner.image
         }) as allWinners,
         collect(DISTINCT {
           id: dancer.id,
           displayName: dancer.displayName,
           username: dancer.username,
           avatar: dancer.avatar,
           image: dancer.image
         }) as allDancers,
         collect(DISTINCT {
           id: choreographer.id,
           displayName: choreographer.displayName,
           username: choreographer.username,
           avatar: choreographer.avatar,
           image: choreographer.image
         }) as allChoreographers,
         collect(DISTINCT {
           id: teacher.id,
           displayName: teacher.displayName,
           username: teacher.username,
           avatar: teacher.avatar,
           image: teacher.image
         }) as allTeachers
    WITH s, b, v,
         [w in allWinners WHERE w.id IS NOT NULL] as winners,
         [d in allDancers WHERE d.id IS NOT NULL] as dancers,
         [c in allChoreographers WHERE c.id IS NOT NULL] as choreographers,
         [t in allTeachers WHERE t.id IS NOT NULL] as teachers,
         CASE 
           WHEN 'BattleVideo' IN labels(v) THEN 'battle'
           WHEN 'FreestyleVideo' IN labels(v) THEN 'freestyle'
           WHEN 'ChoreographyVideo' IN labels(v) THEN 'choreography'
           WHEN 'ClassVideo' IN labels(v) THEN 'class'
           WHEN 'TrailerVideo' IN labels(v) THEN 'trailer'
           WHEN 'OtherVideo' IN labels(v) THEN 'other'
           ELSE 'battle'
         END as videoType
    WHERE size(winners) > 0 OR size(dancers) > 0 OR size(choreographers) > 0 OR size(teachers) > 0
    RETURN s.id as sectionId, b.id as bracketId, v.id as videoId, 
           winners as taggedWinners,
           dancers as taggedDancers,
           choreographers as taggedChoreographers,
           teachers as taggedTeachers,
           videoType
  `,
    { id }
  );

  // Get tagged users for direct section videos
  const sectionVideoUsersResult = await session.run(
    `
    MATCH (e:Event {id: $id})<-[:IN]-(s:Section)<-[:IN]-(v:Video)
    OPTIONAL MATCH (v)<-[:WINNER]-(winner:User)
    OPTIONAL MATCH (v)<-[:DANCER]-(dancer:User)
    OPTIONAL MATCH (v)<-[:CHOREOGRAPHER]-(choreographer:User)
    OPTIONAL MATCH (v)<-[:TEACHER]-(teacher:User)
    WITH s, v, 
         collect(DISTINCT {
           id: winner.id,
           displayName: winner.displayName,
           username: winner.username,
           avatar: winner.avatar,
           image: winner.image
         }) as allWinners,
         collect(DISTINCT {
           id: dancer.id,
           displayName: dancer.displayName,
           username: dancer.username,
           avatar: dancer.avatar,
           image: dancer.image
         }) as allDancers,
         collect(DISTINCT {
           id: choreographer.id,
           displayName: choreographer.displayName,
           username: choreographer.username,
           avatar: choreographer.avatar,
           image: choreographer.image
         }) as allChoreographers,
         collect(DISTINCT {
           id: teacher.id,
           displayName: teacher.displayName,
           username: teacher.username,
           avatar: teacher.avatar,
           image: teacher.image
         }) as allTeachers
    WITH s, v,
         [w in allWinners WHERE w.id IS NOT NULL] as winners,
         [d in allDancers WHERE d.id IS NOT NULL] as dancers,
         [c in allChoreographers WHERE c.id IS NOT NULL] as choreographers,
         [t in allTeachers WHERE t.id IS NOT NULL] as teachers,
         CASE 
           WHEN 'BattleVideo' IN labels(v) THEN 'battle'
           WHEN 'FreestyleVideo' IN labels(v) THEN 'freestyle'
           WHEN 'ChoreographyVideo' IN labels(v) THEN 'choreography'
           WHEN 'ClassVideo' IN labels(v) THEN 'class'
           WHEN 'TrailerVideo' IN labels(v) THEN 'trailer'
           WHEN 'OtherVideo' IN labels(v) THEN 'other'
           ELSE 'battle'
         END as videoType
    WHERE size(winners) > 0 OR size(dancers) > 0 OR size(choreographers) > 0 OR size(teachers) > 0
    RETURN s.id as sectionId, v.id as videoId, 
           winners as taggedWinners,
           dancers as taggedDancers,
           choreographers as taggedChoreographers,
           teachers as taggedTeachers,
           videoType
  `,
    { id }
  );

  // Get section winners using :WINNER relationship type
  const sectionWinnersResult = await session.run(
    `
    MATCH (e:Event {id: $id})<-[:IN]-(s:Section)<-[r:WINNER]-(u:User)
    RETURN s.id as sectionId, collect({
      id: u.id,
      displayName: u.displayName,
      username: u.username,
      avatar: u.avatar,
      image: u.image
    }) as winners
  `,
    { id }
  );

  // Get section judges using :JUDGE relationship type
  const sectionJudgesResult = await session.run(
    `
    MATCH (e:Event {id: $id})<-[:IN]-(s:Section)<-[r:JUDGE]-(u:User)
    RETURN s.id as sectionId, collect({
      id: u.id,
      displayName: u.displayName,
      username: u.username,
      avatar: u.avatar,
      image: u.image
    }) as judges
  `,
    { id }
  );

  // Get section styles
  const sectionStylesResult = await session.run(
    `
    MATCH (e:Event {id: $id})<-[:IN]-(s:Section)-[:STYLE]->(style:Style)
    RETURN s.id as sectionId, collect(style.name) as styles
  `,
    { id }
  );

  // Get video styles (direct section videos)
  const sectionVideoStylesResult = await session.run(
    `
    MATCH (e:Event {id: $id})<-[:IN]-(s:Section)<-[:IN]-(v:Video)-[:STYLE]->(style:Style)
    RETURN s.id as sectionId, v.id as videoId, collect(style.name) as styles
  `,
    { id }
  );

  // Get video styles (bracket videos)
  const bracketVideoStylesResult = await session.run(
    `
    MATCH (e:Event {id: $id})<-[:IN]-(s:Section)<-[:IN]-(b:Bracket)<-[:IN]-(v:Video)-[:STYLE]->(style:Style)
    RETURN s.id as sectionId, b.id as bracketId, v.id as videoId, collect(style.name) as styles
  `,
    { id }
  );

  // Get section applyStylesToVideos property
  const sectionApplyStylesResult = await session.run(
    `
    MATCH (e:Event {id: $id})<-[:IN]-(s:Section)
    RETURN s.id as sectionId, s.applyStylesToVideos as applyStylesToVideos
  `,
    { id }
  );

  // Get event styles
  const eventStylesResult = await session.run(
    `
    MATCH (e:Event {id: $id})-[:STYLE]->(style:Style)
    RETURN collect(style.name) as styles
  `,
    { id }
  );

  // Get gallery
  const galleryResult = await session.run(
    `
    MATCH (e:Event {id: $id})<-[:PHOTO]-(galleryPic:Image:Gallery)
    RETURN collect({
      id: galleryPic.id,
      title: galleryPic.title,
      url: galleryPic.url,
      caption: galleryPic.caption,
      type: "gallery"
    }) as gallery
  `,
    { id }
  );

  session.close();

  const eventRecord = eventResult.records[0];
  if (!eventRecord) {
    return null;
  }

  const eventData = eventRecord.get("event");
  const eventType = eventRecord.get("eventType");
  const poster = eventRecord.get("poster");
  const originalPoster = eventRecord.get("originalPoster");
  const city = eventRecord.get("city");
  const roles = rolesResult.records[0]?.get("roles") || [];
  const gallery = galleryResult.records[0]?.get("gallery") || [];
  const eventStyles = normalizeStyleNames(
    (eventStylesResult.records[0]?.get("styles") || []) as string[],
    { strict: false }
  );

  // Process sections
  const sections = sectionsResult.records[0]?.get("sections") || [];
  const bracketVideos = bracketVideosResult.records.map(
    (record): BracketVideoRecord => ({
      sectionId: record.get("sectionId"),
      bracketId: record.get("bracketId"),
      videos: record.get("videos"),
    })
  );

  const bracketVideoUsers = bracketVideoUsersResult.records.map(
    (record): BracketVideoUserRecord => ({
      sectionId: record.get("sectionId"),
      bracketId: record.get("bracketId"),
      videoId: record.get("videoId"),
      videoType: record.get("videoType") || "battle",
      taggedWinners: record.get("taggedWinners") || [],
      taggedDancers: record.get("taggedDancers") || [],
      taggedChoreographers: record.get("taggedChoreographers") || [],
      taggedTeachers: record.get("taggedTeachers") || [],
    })
  );

  // Create maps for styles
  const sectionStylesMap = new Map<string, string[]>();
  sectionStylesResult.records.forEach((record) => {
    sectionStylesMap.set(
      record.get("sectionId"),
      normalizeStyleNames((record.get("styles") || []) as string[], {
        strict: false,
      })
    );
  });

  const sectionVideoStylesMap = new Map<string, string[]>();
  sectionVideoStylesResult.records.forEach((record) => {
    const key = `${record.get("sectionId")}:${record.get("videoId")}`;
    sectionVideoStylesMap.set(
      key,
      normalizeStyleNames((record.get("styles") || []) as string[], {
        strict: false,
      })
    );
  });

  const bracketVideoStylesMap = new Map<string, string[]>();
  bracketVideoStylesResult.records.forEach((record) => {
    const key = `${record.get("sectionId")}:${record.get(
      "bracketId"
    )}:${record.get("videoId")}`;
    bracketVideoStylesMap.set(
      key,
      normalizeStyleNames((record.get("styles") || []) as string[], {
        strict: false,
      })
    );
  });

  const sectionApplyStylesMap = new Map<string, boolean>();
  sectionApplyStylesResult.records.forEach((record) => {
    sectionApplyStylesMap.set(
      record.get("sectionId"),
      record.get("applyStylesToVideos") || false
    );
  });

  // Create map of section winners
  const sectionWinnersMap = new Map<string, UserSearchItem[]>();
  sectionWinnersResult.records.forEach((record) => {
    const sectionId = record.get("sectionId");
    const winners = (record.get("winners") || []).filter(
      (w: UserSearchItem) => w.id !== null && w.id !== undefined
    );
    sectionWinnersMap.set(sectionId, winners);
  });

  // Create map of section judges
  const sectionJudgesMap = new Map<string, UserSearchItem[]>();
  sectionJudgesResult.records.forEach((record) => {
    const sectionId = record.get("sectionId");
    const judges = (record.get("judges") || []).filter(
      (j: UserSearchItem) => j.id !== null && j.id !== undefined
    );
    sectionJudgesMap.set(sectionId, judges);
  });

  // Update sections with bracket videos and tagged users
  sections.forEach((section: Section) => {
    section.styles = sectionStylesMap.get(section.id) || [];
    section.applyStylesToVideos =
      sectionApplyStylesMap.get(section.id) || false;
    section.winners = sectionWinnersMap.get(section.id) || [];
    section.judges = sectionJudgesMap.get(section.id) || [];
    // Poster is already included in the query result

    // Add tagged users and styles to direct section videos
    section.videos.forEach((video: Video) => {
      const userData = sectionVideoUsersResult.records.find(
        (record) =>
          record.get("sectionId") === section.id &&
          record.get("videoId") === video.id
      );
      const videoType = video.type || "battle";

      if (userData) {
        video.taggedWinners = userData.get("taggedWinners") || [];
        video.taggedDancers = userData.get("taggedDancers") || [];
        if (videoType === "choreography") {
          video.taggedChoreographers =
            userData.get("taggedChoreographers") || [];
        }
        if (videoType === "class") {
          video.taggedTeachers = userData.get("taggedTeachers") || [];
        }
      } else {
        video.taggedWinners = [];
        video.taggedDancers = [];
        if (videoType === "choreography") {
          video.taggedChoreographers = [];
        }
        if (videoType === "class") {
          video.taggedTeachers = [];
        }
      }

      const styleKey = `${section.id}:${video.id}`;
      video.styles = sectionVideoStylesMap.get(styleKey) || [];
    });

    // Add videos and tagged users to brackets
    section.brackets.forEach((bracket: Bracket) => {
      const bracketVideoData = bracketVideos.find(
        (bv) => bv.sectionId === section.id && bv.bracketId === bracket.id
      );
      if (bracketVideoData) {
        bracket.videos = bracketVideoData.videos;

        bracket.videos.forEach((video: Video) => {
          const userData = bracketVideoUsers.find(
            (bvu: BracketVideoUserRecord) =>
              bvu.sectionId === section.id &&
              bvu.bracketId === bracket.id &&
              bvu.videoId === video.id
          );
          const videoType = video.type || "battle";

          if (userData) {
            video.taggedWinners = userData.taggedWinners || [];
            video.taggedDancers = userData.taggedDancers || [];
            if (videoType === "choreography") {
              video.taggedChoreographers = userData.taggedChoreographers || [];
            }
            if (videoType === "class") {
              video.taggedTeachers = userData.taggedTeachers || [];
            }
          } else {
            video.taggedWinners = [];
            video.taggedDancers = [];
            if (videoType === "choreography") {
              video.taggedChoreographers = [];
            }
            if (videoType === "class") {
              video.taggedTeachers = [];
            }
          }

          const styleKey = `${section.id}:${bracket.id}:${video.id}`;
          video.styles = bracketVideoStylesMap.get(styleKey) || [];
        });
      } else {
        bracket.videos = [];
      }
    });
  });

  // Parse dates - must be an array (required)
  let dates: EventDate[] = [];
  if (eventData.dates) {
    try {
      const parsedDates =
        typeof eventData.dates === "string"
          ? JSON.parse(eventData.dates)
          : eventData.dates;
      dates = Array.isArray(parsedDates) ? parsedDates : [];
    } catch (error) {
      console.error("Error parsing dates array:", error);
      dates = [];
    }
  }

  // Build eventDetails object with all possible properties
  const eventDetails: EventDetails = {
    title: eventData.title,
    series: eventData.series || undefined,
    description: eventData.description,
    location: eventData.location,
    cost: eventData.cost,
    prize: eventData.prize,
    schedule: eventData.schedule,
    creatorId: eventData.creatorId,
    poster: poster || null,
    originalPoster: originalPoster || null,
    city: city || {
      id: "",
      name: "",
      countryCode: "",
      region: "",
    },
    dates: dates || [],
    styles: eventStyles,
    eventType: (eventType as EventType) || "Other", // Always set eventType, default to "Other"
    status: (eventData.status as "hidden" | "visible") || "visible",
    website: eventData.website || undefined,
    instagram: eventData.instagram || undefined,
    youtube: eventData.youtube || undefined,
    facebook: eventData.facebook || undefined,
  };

  // Enrich all users with city and styles from Postgres UserCard table
  // Collect all users that need enrichment
  const allUsers: UserSearchItem[] = [];

  // Collect role users
  roles.forEach((role: Role) => {
    if (role.user) {
      allUsers.push(role.user);
    }
  });

  // Collect section winners and video tagged users
  sections.forEach((section: Section) => {
    if (section.winners) {
      allUsers.push(...section.winners);
    }
    section.videos.forEach((video: Video) => {
      if (video.taggedDancers) allUsers.push(...video.taggedDancers);
      if (video.taggedWinners) allUsers.push(...video.taggedWinners);
      if ((video as ChoreographyVideo).taggedChoreographers) {
        allUsers.push(...(video as ChoreographyVideo).taggedChoreographers!);
      }
      if ((video as ClassVideo).taggedTeachers) {
        allUsers.push(...(video as ClassVideo).taggedTeachers!);
      }
    });
    section.brackets?.forEach((bracket: Bracket) => {
      bracket.videos.forEach((video: Video) => {
        if (video.taggedDancers) allUsers.push(...video.taggedDancers);
        if (video.taggedWinners) allUsers.push(...video.taggedWinners);
        if ((video as ChoreographyVideo).taggedChoreographers) {
          allUsers.push(...(video as ChoreographyVideo).taggedChoreographers!);
        }
        if ((video as ClassVideo).taggedTeachers) {
          allUsers.push(...(video as ClassVideo).taggedTeachers!);
        }
      });
    });
  });

  // Enrich all users at once
  const enrichedUsers = await enrichUsersWithCardData(allUsers);

  // Create a map for quick lookup by user ID
  const enrichedUserMap = new Map(enrichedUsers.map((u) => [u.id, u]));

  // Apply enriched data back to all user references
  const applyEnrichment = (user: UserSearchItem): UserSearchItem => {
    const enriched = user.id ? enrichedUserMap.get(user.id) : undefined;
    if (enriched) {
      user.city = enriched.city;
      user.styles = enriched.styles;
      user.image = user.image || enriched.image;
    }
    return user;
  };

  // Apply to roles
  roles.forEach((role: Role) => {
    if (role.user) {
      applyEnrichment(role.user);
    }
  });

  // Apply to sections and videos
  sections.forEach((section: Section) => {
    section.winners?.forEach(applyEnrichment);
    section.videos.forEach((video: Video) => {
      video.taggedDancers?.forEach(applyEnrichment);
      video.taggedWinners?.forEach(applyEnrichment);
      (video as ChoreographyVideo).taggedChoreographers?.forEach(
        applyEnrichment
      );
      (video as ClassVideo).taggedTeachers?.forEach(applyEnrichment);
    });
    section.brackets?.forEach((bracket: Bracket) => {
      bracket.videos.forEach((video: Video) => {
        video.taggedDancers?.forEach(applyEnrichment);
        video.taggedWinners?.forEach(applyEnrichment);
        (video as ChoreographyVideo).taggedChoreographers?.forEach(
          applyEnrichment
        );
        (video as ClassVideo).taggedTeachers?.forEach(applyEnrichment);
      });
    });
  });

  // Build the result object
  const result: Event = {
    id: eventData.id,
    createdAt: new Date(eventData.createdAt),
    updatedAt: new Date(eventData.updatedAt),
    eventDetails: eventDetails,
    roles,
    sections,
    gallery,
  };

  return result;
};

/**
 * Delete an event and all its associated nodes (images, sections, brackets, videos).
 * The graph does not cascade: deleting only the event would leave every one of
 * those behind, attached to nothing.
 * Also deletes the event card from PostgreSQL (which cascades to event dates and section cards)
 */
export const deleteEvent = async (eventId: string): Promise<boolean> => {
  const session = driver.session();

  try {
    // Delete from Neo4j
    await session.run(
      `
      MATCH (e:Event {id: $id})
      OPTIONAL MATCH (e)<-[:IN*1..4]-(part)
      WHERE part:Section OR part:Bracket OR part:Video
      WITH e, collect(DISTINCT part) AS parts
      UNWIND [e] + parts AS owner
      OPTIONAL MATCH (owner)<-[:PHOTO|POSTER_OF|ORIGINAL_POSTER_OF]-(image:Image)
      WITH e, parts, collect(DISTINCT image) AS images
      FOREACH (n IN parts + images | DETACH DELETE n)
      DETACH DELETE e
    `,
      { id: eventId }
    );

    // Delete from PostgreSQL (cascades to EventDate and SectionCard)
    // Use deleteMany to avoid error if record doesn't exist
    await prisma.eventCard.deleteMany({
      where: { eventId },
    });

    await session.close();
    return true;
  } catch (error) {
    await session.close();
    throw error;
  }
};

/**
 * Helper function to get userId from UserSearchItem.
 * If id is present, returns it. Otherwise, looks up user by username.
 * Throws error if user not found.
 */
async function getUserIdFromUserSearchItem(
  user: UserSearchItem
): Promise<string> {
  if (user.id) {
    return user.id;
  }

  if (!user.username) {
    throw new Error(
      `User must have either id or username. Got: ${JSON.stringify(user)}`
    );
  }

  const userRecord = await getUserByUsername(user.username);
  if (!userRecord || !userRecord.id) {
    throw new Error(`User not found with username: ${user.username}`);
  }

  return userRecord.id;
}

/**
 * Helper function to create user relationships for a video based on video type
 */
async function createVideoUserRelationships(
  video: Video,
  videoId: string
): Promise<void> {
  const session = driver.session();
  try {
    if (video.type === "battle") {
      const battleVideo = video as BattleVideo;
      // Create DANCER relationships
      if (battleVideo.taggedDancers && battleVideo.taggedDancers.length > 0) {
        for (const dancer of battleVideo.taggedDancers) {
          const userId = await getUserIdFromUserSearchItem(dancer);
          await session.run(
            `MATCH (v:Video {id: $videoId})
             MERGE (u:User {id: $userId})
             MERGE (u)-[:DANCER]->(v)`,
            { videoId, userId }
          );
        }
      }
      // Create WINNER relationships
      if (battleVideo.taggedWinners && battleVideo.taggedWinners.length > 0) {
        for (const winner of battleVideo.taggedWinners) {
          const userId = await getUserIdFromUserSearchItem(winner);
          await session.run(
            `MATCH (v:Video {id: $videoId})
             MERGE (u:User {id: $userId})
             MERGE (u)-[:WINNER]->(v)`,
            { videoId, userId }
          );
        }
      }
    } else if (video.type === "freestyle") {
      const freestyleVideo = video as FreestyleVideo;
      // Create DANCER relationships
      if (
        freestyleVideo.taggedDancers &&
        freestyleVideo.taggedDancers.length > 0
      ) {
        for (const dancer of freestyleVideo.taggedDancers) {
          const userId = await getUserIdFromUserSearchItem(dancer);
          await session.run(
            `MATCH (v:Video {id: $videoId})
             MERGE (u:User {id: $userId})
             MERGE (u)-[:DANCER]->(v)`,
            { videoId, userId }
          );
        }
      }
    } else if (video.type === "choreography") {
      const choreographyVideo = video as ChoreographyVideo;
      // Create CHOREOGRAPHER relationships
      if (
        choreographyVideo.taggedChoreographers &&
        choreographyVideo.taggedChoreographers.length > 0
      ) {
        for (const choreographer of choreographyVideo.taggedChoreographers) {
          const userId = await getUserIdFromUserSearchItem(choreographer);
          await session.run(
            `MATCH (v:Video {id: $videoId})
             MERGE (u:User {id: $userId})
             MERGE (u)-[:CHOREOGRAPHER]->(v)`,
            { videoId, userId }
          );
        }
      }
      // Create DANCER relationships
      if (
        choreographyVideo.taggedDancers &&
        choreographyVideo.taggedDancers.length > 0
      ) {
        for (const dancer of choreographyVideo.taggedDancers) {
          const userId = await getUserIdFromUserSearchItem(dancer);
          await session.run(
            `MATCH (v:Video {id: $videoId})
             MERGE (u:User {id: $userId})
             MERGE (u)-[:DANCER]->(v)`,
            { videoId, userId }
          );
        }
      }
    } else if (video.type === "class") {
      const classVideo = video as ClassVideo;
      // Create TEACHER relationships
      if (classVideo.taggedTeachers && classVideo.taggedTeachers.length > 0) {
        for (const teacher of classVideo.taggedTeachers) {
          const userId = await getUserIdFromUserSearchItem(teacher);
          await session.run(
            `MATCH (v:Video {id: $videoId})
             MERGE (u:User {id: $userId})
             MERGE (u)-[:TEACHER]->(v)`,
            { videoId, userId }
          );
        }
      }
      // Create DANCER relationships
      if (classVideo.taggedDancers && classVideo.taggedDancers.length > 0) {
        for (const dancer of classVideo.taggedDancers) {
          const userId = await getUserIdFromUserSearchItem(dancer);
          await session.run(
            `MATCH (v:Video {id: $videoId})
             MERGE (u:User {id: $userId})
             MERGE (u)-[:DANCER]->(v)`,
            { videoId, userId }
          );
        }
      }
    } else if (video.type === "other") {
      const otherVideo = video as OtherVideo;
      // Create DANCER relationships
      if (otherVideo.taggedDancers && otherVideo.taggedDancers.length > 0) {
        for (const dancer of otherVideo.taggedDancers) {
          const userId = await getUserIdFromUserSearchItem(dancer);
          await session.run(
            `MATCH (v:Video {id: $videoId})
             MERGE (u:User {id: $userId})
             MERGE (u)-[:DANCER]->(v)`,
            { videoId, userId }
          );
        }
      }
      // Create WINNER relationships
      if (otherVideo.taggedWinners && otherVideo.taggedWinners.length > 0) {
        for (const winner of otherVideo.taggedWinners) {
          const userId = await getUserIdFromUserSearchItem(winner);
          await session.run(
            `MATCH (v:Video {id: $videoId})
             MERGE (u:User {id: $userId})
             MERGE (u)-[:WINNER]->(v)`,
            { videoId, userId }
          );
        }
      }
      // Create CHOREOGRAPHER relationships
      if (
        otherVideo.taggedChoreographers &&
        otherVideo.taggedChoreographers.length > 0
      ) {
        for (const choreographer of otherVideo.taggedChoreographers) {
          const userId = await getUserIdFromUserSearchItem(choreographer);
          await session.run(
            `MATCH (v:Video {id: $videoId})
             MERGE (u:User {id: $userId})
             MERGE (u)-[:CHOREOGRAPHER]->(v)`,
            { videoId, userId }
          );
        }
      }
      // Create TEACHER relationships
      if (otherVideo.taggedTeachers && otherVideo.taggedTeachers.length > 0) {
        for (const teacher of otherVideo.taggedTeachers) {
          const userId = await getUserIdFromUserSearchItem(teacher);
          await session.run(
            `MATCH (v:Video {id: $videoId})
             MERGE (u:User {id: $userId})
             MERGE (u)-[:TEACHER]->(v)`,
            { videoId, userId }
          );
        }
      }
    }
  } finally {
    await session.close();
  }
}

/**
 * Helper function to create gallery photos
 */
const createGalleryPhotos = async (eventId: string, gallery: Image[]) => {
  if (gallery.length === 0) return;
  const session = driver.session();
  try {
    for (const pic of gallery) {
      // Normalize caption: trim whitespace and set to null if empty
      const caption = pic.caption?.trim() || null;

      await session.run(
        `MATCH (e:Event {id: $eventId})
         MERGE (p:Image:Gallery {id: $picId})
         ON CREATE SET
           p.title = $title,
           p.url = $url,
           p.caption = $caption
         ON MATCH SET
           p.title = $title,
           p.url = $url,
           p.caption = $caption
         MERGE (p)-[:PHOTO]->(e)`,
        {
          eventId,
          picId: pic.id,
          title: pic.title,
          url: pic.url,
          caption: caption,
        }
      );
    }
  } finally {
    await session.close();
  }
};

/**
 * Helper function to create sections
 */
const createSections = async (eventId: string, sections: Section[]) => {
  if (sections.length === 0) return;
  const session = driver.session();
  try {
    // Check for duplicate section titles within this event
    const existingSections = await session.run(
      `MATCH (e:Event {id: $eventId})<-[:IN]-(s:Section)
       RETURN s.title as title`,
      { eventId }
    );

    const existingTitles = new Set(
      existingSections.records.map((r) => r.get("title").toLowerCase().trim())
    );

    // Validate uniqueness before creating
    for (const sec of sections) {
      const normalizedTitle = sec.title.toLowerCase().trim();
      if (existingTitles.has(normalizedTitle)) {
        throw new Error(
          `Section title "${sec.title}" already exists in this event. Section titles must be unique within an event.`
        );
      }
      existingTitles.add(normalizedTitle);
    }

    for (let index = 0; index < sections.length; index++) {
      const sec = sections[index];
      // Get section type label (if provided)
      const sectionType = sec.sectionType;
      const sectionTypeLabel = getSectionTypeLabel(sectionType);

      // Create section
      await session.run(
        `MATCH (e:Event {id: $eventId})
         MERGE (s:Section {id: $sectionId})
         ON CREATE SET
           s.title = $title,
           s.description = $description,
           s.applyStylesToVideos = $applyStylesToVideos,
           s.bgColor = $bgColor,
           s.date = $date,
           s.startTime = $startTime,
           s.endTime = $endTime,
           s.position = $position
         ON MATCH SET
           s.title = $title,
           s.description = $description,
           s.applyStylesToVideos = $applyStylesToVideos,
           s.bgColor = $bgColor,
           s.date = $date,
           s.startTime = $startTime,
           s.endTime = $endTime,
           s.position = $position
         WITH s, e
         // Remove old section type labels if section type changed
         CALL apoc.create.removeLabels(s, $sectionTypeLabels) YIELD node as removedNode
         WITH removedNode as s, e
         MERGE (s)-[:IN]->(e)`,
        {
          eventId,
          sectionId: sec.id,
          title: sec.title,
          description: sec.description || null,
          applyStylesToVideos: sec.applyStylesToVideos || false,
          bgColor: sec.bgColor || null,
          date: sec.date || null,
          startTime: sec.startTime || null,
          endTime: sec.endTime || null,
          position: int(index),
          sectionTypeLabels: getAllSectionTypeLabels(),
        }
      );

      // Add section type label if provided
      if (sectionTypeLabel) {
        await session.run(
          `MATCH (s:Section {id: $sectionId})
           CALL apoc.create.addLabels(s, [$sectionTypeLabel]) YIELD node
           RETURN node`,
          {
            sectionId: sec.id,
            sectionTypeLabel: sectionTypeLabel,
          }
        );
      }

      // Handle section poster
      await session.run(
        `MATCH (s:Section {id: $sectionId})
         OPTIONAL MATCH (oldPoster:Image)-[r:POSTER_OF]->(s)
         DELETE r
         WITH s
         FOREACH (poster IN CASE WHEN $poster IS NOT NULL AND $poster.id IS NOT NULL THEN [$poster] ELSE [] END |
           MERGE (newPoster:Image:Gallery {id: poster.id})
           ON CREATE SET
             newPoster.title = poster.title,
             newPoster.url = poster.url
           SET
             newPoster.title = poster.title,
             newPoster.url = poster.url
           MERGE (newPoster)-[:POSTER_OF]->(s)
         )`,
        {
          sectionId: sec.id,
          poster: sec.poster || null,
        }
      );

      // Update section style relationships - delete old ones first
      await session.run(
        `MATCH (s:Section {id: $sectionId})-[r:STYLE]->(:Style)
         DELETE r`,
        { sectionId: sec.id }
      );

      // Create section style relationships if applyStylesToVideos is true
      if (sec.applyStylesToVideos && sec.styles && sec.styles.length > 0) {
        const normalizedStyles = normalizeStyleNames(sec.styles);
        await session.run(
          `
          MATCH (s:Section {id: $sectionId})
          WITH s, $styles AS styles
          UNWIND styles AS styleName
          MERGE (style:Style {name: styleName})
          MERGE (s)-[:STYLE]->(style)
          `,
          { sectionId: sec.id, styles: normalizedStyles }
        );
      }
    }
  } finally {
    await session.close();
  }
};

/**
 * Helper function to create brackets
 */
const createBrackets = async (sections: Section[]) => {
  const sectionsWithBrackets = sections.filter(
    (s) => s.hasBrackets && s.brackets?.length > 0
  );
  if (sectionsWithBrackets.length === 0) return;

  const session = driver.session();
  try {
    for (const sec of sectionsWithBrackets) {
      for (
        let bracketIndex = 0;
        bracketIndex < sec.brackets.length;
        bracketIndex++
      ) {
        const br = sec.brackets[bracketIndex];
        await session.run(
          `MATCH (s:Section {id: $sectionId})
           MERGE (b:Bracket {id: $bracketId})
           ON CREATE SET
             b.title = $title,
             b.position = $position
           ON MATCH SET
             b.title = $title,
             b.position = $position
           MERGE (b)-[:IN]->(s)`,
          {
            sectionId: sec.id,
            bracketId: br.id,
            title: br.title,
            position: int(bracketIndex),
          }
        );
      }
    }
  } finally {
    await session.close();
  }
};

/**
 * Helper function to create videos in brackets
 */
const createBracketVideos = async (sections: Section[]) => {
  const sectionsWithBrackets = sections.filter(
    (s) => s.hasBrackets && s.brackets?.length > 0
  );
  if (sectionsWithBrackets.length === 0) return;

  const session = driver.session();
  try {
    for (const sec of sectionsWithBrackets) {
      for (const br of sec.brackets) {
        for (
          let videoIndex = 0;
          videoIndex < (br.videos || []).length;
          videoIndex++
        ) {
          const vid = br.videos[videoIndex];
          // Get video type label
          const videoType = vid.type || "battle";
          const videoLabel = getVideoTypeLabel(videoType);

          await session.run(
            `MATCH (b:Bracket {id: $bracketId})
             MERGE (v:Video {id: $videoId})
             ON CREATE SET
               v.title = $title,
               v.src = $src,
               v.position = $position
             ON MATCH SET
               v.title = $title,
               v.src = $src,
               v.position = $position
             WITH v, b
             CALL apoc.create.removeLabels(v, ${JSON.stringify(
               getAllVideoTypeLabels()
             )}) YIELD node as removedNode
             WITH removedNode as v, b
             CALL apoc.create.addLabels(v, ['Video', $videoLabel]) YIELD node
             MERGE (v)-[:IN]->(b)`,
            {
              bracketId: br.id,
              videoId: vid.id,
              title: vid.title,
              src: vid.src,
              videoLabel: videoLabel,
              position: int(videoIndex),
            }
          );

          // Create user relationships based on video type
          await createVideoUserRelationships(vid, vid.id);

          // Update video style relationships - delete old ones first
          await session.run(
            `MATCH (v:Video {id: $videoId})-[r:STYLE]->(:Style)
             DELETE r`,
            { videoId: vid.id }
          );

          // Create new video style relationships
          const videoStyles = vid.styles || [];
          if (videoStyles.length > 0) {
            const normalizedStyles = normalizeStyleNames(videoStyles);
            await session.run(
              `
              MATCH (v:Video {id: $videoId})
              WITH v, $styles AS styles
              UNWIND styles AS styleName
              MERGE (style:Style {name: styleName})
              MERGE (v)-[:STYLE]->(style)
              `,
              { videoId: vid.id, styles: normalizedStyles }
            );
          }
        }
      }
    }
  } finally {
    await session.close();
  }
};

/**
 * Helper function to create videos directly in sections
 */
const createSectionVideos = async (sections: Section[]) => {
  const sectionsWithVideos = sections.filter(
    (s) => !s.hasBrackets && s.videos?.length > 0
  );
  if (sectionsWithVideos.length === 0) return;

  const session = driver.session();
  try {
    for (const sec of sectionsWithVideos) {
      for (let videoIndex = 0; videoIndex < sec.videos.length; videoIndex++) {
        const vid = sec.videos[videoIndex];
        // Get video type label
        const videoType = vid.type || "battle";
        const videoLabel = getVideoTypeLabel(videoType);

        await session.run(
          `MATCH (s:Section {id: $sectionId})
           MERGE (v:Video {id: $videoId})
           ON CREATE SET
             v.title = $title,
             v.src = $src,
             v.position = $position
           ON MATCH SET
             v.title = $title,
             v.src = $src,
             v.position = $position
           WITH v, s
           CALL apoc.create.removeLabels(v, ${JSON.stringify(
             getAllVideoTypeLabels()
           )}) YIELD node as removedNode
           WITH removedNode as v, s
           CALL apoc.create.addLabels(v, ['Video', $videoLabel]) YIELD node
           MERGE (v)-[:IN]->(s)`,
          {
            sectionId: sec.id,
            videoId: vid.id,
            title: vid.title,
            src: vid.src,
            videoLabel: videoLabel,
            position: int(videoIndex),
          }
        );

        // Create user relationships based on video type
        await createVideoUserRelationships(vid, vid.id);

        // Update video style relationships - delete old ones first
        await session.run(
          `MATCH (v:Video {id: $videoId})-[r:STYLE]->(:Style)
           DELETE r`,
          { videoId: vid.id }
        );

        // Create new video style relationships
        const videoStyles = vid.styles || [];
        if (videoStyles.length > 0) {
          const normalizedStyles = normalizeStyleNames(videoStyles);
          await session.run(
            `
            MATCH (v:Video {id: $videoId})
            WITH v, $styles AS styles
            UNWIND styles AS styleName
            MERGE (style:Style {name: styleName})
            MERGE (v)-[:STYLE]->(style)
            `,
            { videoId: vid.id, styles: normalizedStyles }
          );
        }
      }
    }
  } finally {
    await session.close();
  }
};

/**
 * Unified function to insert any event
 * Handles event type labels dynamically based on eventDetails.eventType
 * @param event - The event object to insert
 * @param teamMembers - Array of team members (separate from roles)
 */
export const insertEvent = async (
  event: Event,
  teamMembers?: Array<{ id: string; username: string; displayName: string }>
): Promise<Event> => {
  // Validate all roles before inserting
  if (event.roles && event.roles.length > 0) {
    for (const role of event.roles) {
      if (!isValidRole(role.title)) {
        throw new Error(
          `Invalid role: ${role.title}. Must be one of: ${AVAILABLE_ROLES.join(
            ", "
          )}`
        );
      }
    }

    // Preprocess roles to ensure all users have ids
    const processedRoles = await Promise.all(
      event.roles.map(async (role) => {
        if (!role.user) {
          return role;
        }
        const userId = await getUserIdFromUserSearchItem(role.user);
        return {
          ...role,
          user: {
            ...role.user,
            id: userId,
          },
        };
      })
    );
    event = {
      ...event,
      roles: processedRoles,
    };
  }

  const session = driver.session();
  const eventDetails = event.eventDetails;
  // Ensure eventType is always set (default to "Battle" if not provided)
  const eventType = eventDetails?.eventType || "Battle";

  // Build event type label if specified
  const eventTypeLabel = getEventTypeLabel(eventType);

  // Handle dates array for Session events
  const datesJson = eventDetails.dates
    ? JSON.stringify(eventDetails.dates)
    : null;
  const canonicalCity = await requireCityFromPostgres(eventDetails.city.id);
  const citySlug = canonicalCity.slug || generateCitySlug(canonicalCity);

  // Get admin user ID as fallback for orphaned events (only if super admin exists)
  const fallbackCreatorId = await getOrCreateSuperAdminUser();

  try {
    const result = await session.run(
      `
      MERGE (e:Event {id: $eventId})
      ON CREATE SET
        e.title = $title,
        e.series = $series,
        e.description = $description,
        e.location = $location,
        e.cost = $cost,
        e.prize = $prize,
        e.startDate = $startDate,
        e.dates = $dates,
        e.schedule = $schedule,
        e.status = $status,
        e.website = $website,
        e.instagram = $instagram,
        e.youtube = $youtube,
        e.facebook = $facebook,
        e.createdAt = $createdAt,
        e.updatedAt = $updatedAt
      ON MATCH SET
        e.title = $title,
        e.series = $series,
        e.description = $description,
        e.location = $location,
        e.cost = $cost,
        e.prize = $prize,
        e.startDate = $startDate,
        e.dates = $dates,
        e.schedule = $schedule,
        e.status = $status,
        e.website = $website,
        e.instagram = $instagram,
        e.youtube = $youtube,
        e.facebook = $facebook,
        e.updatedAt = $updatedAt

      WITH e
      CALL apoc.create.removeLabels(e, ${JSON.stringify(
        getAllEventTypeLabels()
      )}) YIELD node
      RETURN node as e
    `,
      {
        eventId: event.id,
        creatorId: eventDetails.creatorId,
        title: eventDetails.title,
        series: eventDetails.series || null,
        description: eventDetails.description,
        location: eventDetails.location,
        cost: eventDetails.cost || null,
        prize: eventDetails.prize || null,
        // Derive startDate from first date in dates array for database storage
        startDate:
          eventDetails.dates && eventDetails.dates.length > 0
            ? eventDetails.dates[0].date
            : null,
        dates: datesJson,
        schedule: eventDetails.schedule || null,
        status: eventDetails.status || "visible",
        website: eventDetails.website || null,
        instagram: eventDetails.instagram || null,
        youtube: eventDetails.youtube || null,
        facebook: eventDetails.facebook || null,
        createdAt: event.createdAt.toISOString(),
        updatedAt: event.updatedAt.toISOString(),
      }
    );

    // Add event type label if specified
    if (eventTypeLabel) {
      await session.run(
        `MATCH (e:Event {id: $eventId})
         CALL apoc.create.addLabels(e, [$eventTypeLabel]) YIELD node
         RETURN node`,
        { eventId: event.id, eventTypeLabel: eventTypeLabel }
      );
    }

    // Continue with city, poster, creator, and roles
    await session.run(
      `
      MATCH (e:Event {id: $eventId})
      
      MERGE (c:City {id: $city.id})
      ON CREATE SET 
        c.name = $city.name,
        c.countryCode = $city.countryCode,
        c.region = $city.region,
        c.timezone = $city.timezone,
        c.latitude = $city.latitude,
        c.longitude = $city.longitude,
        c.slug = $citySlug
      ON MATCH SET
        c.name = $city.name,
        c.countryCode = $city.countryCode,
        c.region = $city.region,
        c.timezone = $city.timezone,
        c.latitude = $city.latitude,
        c.longitude = $city.longitude,
        c.slug = $citySlug
      MERGE (e)-[:IN]->(c)
      ${COUNTRY_EDGE_CYPHER}

      WITH e
      OPTIONAL MATCH (oldPoster:Image)-[r:POSTER_OF]->(e)
      DELETE r
      WITH e
      FOREACH (poster IN CASE WHEN $poster IS NOT NULL AND $poster.id IS NOT NULL THEN [$poster] ELSE [] END |
        MERGE (newPoster:Image:Gallery {id: poster.id})
        ON CREATE SET
          newPoster.title = poster.title,
          newPoster.url = poster.url
        SET
          newPoster.title = poster.title,
          newPoster.url = poster.url
        MERGE (newPoster)-[:POSTER_OF]->(e)
      )

      WITH e
      OPTIONAL MATCH (oldOriginalPoster:Image)-[r2:ORIGINAL_POSTER_OF]->(e)
      DELETE r2
      WITH e
      FOREACH (originalPoster IN CASE WHEN $originalPoster IS NOT NULL AND $originalPoster.id IS NOT NULL THEN [$originalPoster] ELSE [] END |
        MERGE (newOriginalPoster:Image:Gallery {id: originalPoster.id})
        ON CREATE SET
          newOriginalPoster.title = originalPoster.title,
          newOriginalPoster.url = originalPoster.url
        SET
          newOriginalPoster.title = originalPoster.title,
          newOriginalPoster.url = originalPoster.url
        MERGE (newOriginalPoster)-[:ORIGINAL_POSTER_OF]->(e)
      )

      WITH e
      // Try to match the creator, fallback to admin user if creator doesn't exist
      OPTIONAL MATCH (creator:User {id: $creatorId})
      WITH e, creator, $fallbackCreatorId as fallbackCreatorId
      WITH e,
        CASE 
          WHEN creator IS NOT NULL THEN creator.id
          WHEN fallbackCreatorId IS NOT NULL THEN fallbackCreatorId
          ELSE null
        END as finalCreatorId
      WHERE finalCreatorId IS NOT NULL
      MATCH (finalCreator:User {id: finalCreatorId})
      MERGE (finalCreator)-[:CREATED]->(e)

      WITH e
      CALL {
        WITH e
        WITH e, $roles AS roles
        UNWIND roles AS roleData
        MATCH (u:User { id: roleData.user.id })
        WITH u, e, roleData
        CALL apoc.merge.relationship(u, toUpper(roleData.title), {}, {}, e) YIELD rel
        RETURN count(rel) AS roleCount
      }

      WITH e
      CALL {
        WITH e
        WITH e, $teamMembers AS teamMembers
        UNWIND teamMembers AS memberData
        MATCH (u:User { id: memberData.id })
        MERGE (u)-[:TEAM_MEMBER]->(e)
        RETURN count(u) AS teamMemberCount
      }

      WITH e
      RETURN e as event
    `,
      {
        eventId: event.id,
        creatorId: eventDetails.creatorId,
        fallbackCreatorId: fallbackCreatorId,
        teamMembers: teamMembers || [],
        title: eventDetails.title,
        description: eventDetails.description,
        location: eventDetails.location,
        cost: eventDetails.cost || null,
        prize: eventDetails.prize || null,
        // Derive startDate from first date in dates array for database storage
        startDate:
          eventDetails.dates && eventDetails.dates.length > 0
            ? eventDetails.dates[0].date
            : null,
        dates: datesJson,
        schedule: eventDetails.schedule || null,
        createdAt: event.createdAt.toISOString(),
        updatedAt: event.updatedAt.toISOString(),
        poster: eventDetails.poster,
        originalPoster: eventDetails.originalPoster,
        city: canonicalCity,
        citySlug,
        countryCode: countryCodeForCity(canonicalCity),
        roles: event.roles,
      }
    );

    // Check if query returned results
    // If the user doesn't exist, the MATCH will fail and this will catch it
    if (!result.records || result.records.length === 0) {
      await session.close();
      throw new Error(
        `Failed to create event ${event.id}: No records returned from query. User with ID ${eventDetails.creatorId} may not exist in Neo4j.`
      );
    }

    // Create event styles
    if (eventDetails.styles && eventDetails.styles.length > 0) {
      const normalizedStyles = normalizeStyleNames(eventDetails.styles);
      await session.run(
        `
        MATCH (e:Event {id: $eventId})
        WITH e, $styles AS styles
        UNWIND styles AS styleName
        MERGE (style:Style {name: styleName})
        MERGE (e)-[:STYLE]->(style)
        `,
        { eventId: event.id, styles: normalizedStyles }
      );
    }

    await session.close();

    // Create sections, brackets, videos, and gallery
    await createSections(event.id, event.sections);
    await createBrackets(event.sections);
    await createBracketVideos(event.sections);
    await createSectionVideos(event.sections);
    await createGalleryPhotos(event.id, event.gallery);

    // Create section winners
    for (const section of event.sections) {
      if (section.winners && section.winners.length > 0) {
        const session = driver.session();
        try {
          for (const winner of section.winners) {
            const userId = await getUserIdFromUserSearchItem(winner);
            await session.run(
              `MATCH (s:Section {id: $sectionId})
               MERGE (u:User {id: $userId})
               MERGE (u)-[:WINNER]->(s)`,
              { sectionId: section.id, userId }
            );
          }
        } finally {
          await session.close();
        }
      }
    }

    // Create section judges
    for (const section of event.sections) {
      if (section.judges && section.judges.length > 0) {
        const session = driver.session();
        try {
          for (const judge of section.judges) {
            const userId = await getUserIdFromUserSearchItem(judge);
            await session.run(
              `MATCH (s:Section {id: $sectionId})
               MERGE (u:User {id: $userId})
               MERGE (u)-[:JUDGE]->(s)`,
              { sectionId: section.id, userId }
            );
          }
        } finally {
          await session.close();
        }
      }
    }

    return event;
  } catch (error) {
    await session.close();
    throw error;
  }
};

/**
 * Unified function to edit any event
 * Handles event type label updates dynamically
 * @param event - The event object to edit
 * @param teamMembers - Array of team members (separate from roles)
 */
export const editEvent = async (
  event: Event,
  teamMembers?: Array<{ id: string; username: string; displayName: string }>
): Promise<Event> => {
  const { id } = event;
  const eventDetails = event.eventDetails;

  // Validate all roles before editing
  if (event.roles && event.roles.length > 0) {
    for (const role of event.roles) {
      if (!isValidRole(role.title)) {
        throw new Error(
          `Invalid role: ${role.title}. Must be one of: ${AVAILABLE_ROLES.join(
            ", "
          )}`
        );
      }
    }

    // Preprocess roles to ensure all users have ids
    const processedRoles = await Promise.all(
      event.roles.map(async (role) => {
        if (!role.user) {
          return role;
        }
        const userId = await getUserIdFromUserSearchItem(role.user);
        return {
          ...role,
          user: {
            ...role.user,
            id: userId,
          },
        };
      })
    );
    event = {
      ...event,
      roles: processedRoles,
    };
  }

  const session = driver.session();
  // Ensure eventType is always set (default to "Battle" if not provided)
  const eventType = eventDetails.eventType || "Battle";
  const eventTypeLabel = getEventTypeLabel(eventType);

  // Handle dates array for Session events
  const datesJson = eventDetails.dates
    ? JSON.stringify(eventDetails.dates)
    : null;
  const canonicalCity = await requireCityFromPostgres(eventDetails.city.id);
  const citySlug = canonicalCity.slug || generateCitySlug(canonicalCity);

  try {
    // Start transaction
    const tx = session.beginTransaction();

    // Get current event type labels to remove
    const currentLabelsResult = await tx.run(
      `MATCH (e:Event {id: $id})
       RETURN labels(e) as labels`,
      { id }
    );

    const currentLabels = currentLabelsResult.records[0]?.get("labels") || [];
    const allEventTypeLabels = getAllEventTypeLabels();
    const currentEventTypeLabels = currentLabels.filter((label: string) =>
      allEventTypeLabels.includes(label)
    );

    // Update event properties
    await tx.run(
      `MATCH (e:Event {id: $id})
       SET e.title = $title,
           e.series = $series,
           e.description = $description,
           e.location = $location,
           e.cost = $cost,
           e.prize = $prize,
           e.startDate = $startDate,
           e.dates = $dates,
           e.schedule = $schedule,
           e.status = COALESCE($status, e.status, 'visible'),
           e.website = $website,
           e.instagram = $instagram,
           e.youtube = $youtube,
           e.facebook = $facebook,
           e.updatedAt = $updatedAt`,
      {
        id,
        title: eventDetails.title,
        series: eventDetails.series || null,
        description: eventDetails.description,
        location: eventDetails.location,
        cost: eventDetails.cost || null,
        prize: eventDetails.prize || null,
        // Derive startDate from first date in dates array for database storage
        startDate:
          eventDetails.dates && eventDetails.dates.length > 0
            ? eventDetails.dates[0].date
            : null,
        dates: datesJson,
        schedule: eventDetails.schedule || null,
        status: eventDetails.status || null,
        website: eventDetails.website || null,
        instagram: eventDetails.instagram || null,
        youtube: eventDetails.youtube || null,
        facebook: eventDetails.facebook || null,
        updatedAt: event.updatedAt.toISOString(),
      }
    );

    // Remove old event type labels and add new one
    if (currentEventTypeLabels.length > 0) {
      await tx.run(
        `MATCH (e:Event {id: $id})
         CALL apoc.create.removeLabels(e, $oldLabels) YIELD node
         RETURN node`,
        { id, oldLabels: currentEventTypeLabels }
      );
    }

    // Add new event type label if specified
    if (eventTypeLabel) {
      await tx.run(
        `MATCH (e:Event {id: $id})
         CALL apoc.create.addLabels(e, [$eventTypeLabel]) YIELD node
         RETURN node`,
        { id, eventTypeLabel: eventTypeLabel }
      );
    }

    // Update city relationship, and the country edges that must track it.
    // OPTIONAL MATCH on the old city edge: an event with no city yet (a
    // country-only event published by the auto-manager) must still be
    // updatable — a plain MATCH here would silently skip the whole statement.
    await tx.run(
      `MATCH (e:Event {id: $id})
       WITH e
       OPTIONAL MATCH (e)-[i:IN]->(:City)
       DELETE i
       WITH e
       MERGE (c:City {id: $city.id})
       ON CREATE SET 
         c.name = $city.name,
         c.countryCode = $city.countryCode,
         c.region = $city.region,
         c.timezone = $city.timezone,
         c.latitude = $city.latitude,
         c.longitude = $city.longitude,
         c.slug = $citySlug
       ON MATCH SET
         c.name = $city.name,
         c.countryCode = $city.countryCode,
         c.region = $city.region,
         c.timezone = $city.timezone,
         c.latitude = $city.latitude,
         c.longitude = $city.longitude,
         c.slug = $citySlug
       MERGE (e)-[:IN]->(c)` + COUNTRY_EDGE_CYPHER,
      {
        id,
        city: canonicalCity,
        citySlug,
        countryCode: countryCodeForCity(canonicalCity),
      }
    );

    // Update poster
    await tx.run(
      `MATCH (e:Event {id: $id})
       OPTIONAL MATCH (oldPoster:Image)-[r:POSTER_OF]->(e)
       DELETE r
       WITH e
       FOREACH (poster IN CASE WHEN $poster IS NOT NULL AND $poster.id IS NOT NULL THEN [$poster] ELSE [] END |
         MERGE (newPoster:Image:Gallery { id: poster.id })
         ON CREATE SET
           newPoster.title = poster.title,
           newPoster.url = poster.url
         SET
           newPoster.title = poster.title,
           newPoster.url = poster.url
         MERGE (newPoster)-[:POSTER_OF]->(e)
       )`,
      { id, poster: eventDetails.poster }
    );

    // Update originalPoster
    await tx.run(
      `MATCH (e:Event {id: $id})
       OPTIONAL MATCH (oldOriginalPoster:Image)-[r:ORIGINAL_POSTER_OF]->(e)
       DELETE r
       WITH e
       FOREACH (originalPoster IN CASE WHEN $originalPoster IS NOT NULL AND $originalPoster.id IS NOT NULL THEN [$originalPoster] ELSE [] END |
         MERGE (newOriginalPoster:Image:Gallery { id: originalPoster.id })
         ON CREATE SET
           newOriginalPoster.title = originalPoster.title,
           newOriginalPoster.url = originalPoster.url
         SET
           newOriginalPoster.title = originalPoster.title,
           newOriginalPoster.url = originalPoster.url
         MERGE (newOriginalPoster)-[:ORIGINAL_POSTER_OF]->(e)
       )`,
      { id, originalPoster: eventDetails.originalPoster }
    );

    // Update event styles
    await tx.run(
      `MATCH (e:Event {id: $id})-[r:STYLE]->(:Style)
       DELETE r`,
      { id }
    );

    if (eventDetails.styles && eventDetails.styles.length > 0) {
      const normalizedStyles = normalizeStyleNames(eventDetails.styles);
      await tx.run(
        `
        MATCH (e:Event {id: $id})
        WITH e, $styles AS styles
        UNWIND styles AS styleName
        MERGE (style:Style {name: styleName})
        MERGE (e)-[:STYLE]->(style)
        `,
        { id, styles: normalizedStyles }
      );
    }

    // Update roles (exclude TEAM_MEMBER - team members are handled separately)
    const validRoleFormats = getNeo4jRoleFormats().filter(
      (r) => r !== "TEAM_MEMBER"
    );
    const regularRoles = event.roles.filter(
      (r) => r.user && r.title !== "TEAM_MEMBER"
    );

    // Handle regular roles
    if (regularRoles.length > 0) {
      await tx.run(
        `MATCH (e:Event {id: $id})
         UNWIND $roles AS roleData
         MERGE (u:User { id: roleData.user.id })
         WITH u, e, roleData
         CALL apoc.merge.relationship(u, toUpper(roleData.title), {}, {}, e)
         YIELD rel
         RETURN e, u
         `,
        { id, roles: regularRoles }
      );
    }

    // Delete roles not in the new list (but preserve CREATED relationship)
    if (regularRoles.length > 0) {
      await tx.run(
        `MATCH (e:Event {id: $id})
         MATCH (u:User)-[r]->(e)
         WHERE type(r) IN $validRoles AND NOT u.id IN [role IN $roles | role.user.id]
         DELETE r`,
        { id, roles: regularRoles, validRoles: validRoleFormats }
      );
    } else {
      await tx.run(
        `MATCH (e:Event {id: $id})
         MATCH (u:User)-[r]->(e)
         WHERE type(r) IN $validRoles
         DELETE r`,
        { id, validRoles: validRoleFormats }
      );
    }

    // Handle Team Members (separate from roles)
    if (teamMembers && teamMembers.length > 0) {
      // Add/update team members
      await tx.run(
        `MATCH (e:Event {id: $id})
         UNWIND $teamMembers AS memberData
         MERGE (u:User { id: memberData.id })
         MERGE (u)-[:TEAM_MEMBER]->(e)
         RETURN e, u
         `,
        { id, teamMembers }
      );

      // Delete team members not in the new list
      await tx.run(
        `MATCH (e:Event {id: $id})
         MATCH (u:User)-[r:TEAM_MEMBER]->(e)
         WHERE NOT u.id IN [member IN $teamMembers | member.id]
         DELETE r`,
        { id, teamMembers }
      );
    } else {
      // Remove all team members if none provided
      await tx.run(
        `MATCH (e:Event {id: $id})
         MATCH (u:User)-[r:TEAM_MEMBER]->(e)
         DELETE r`,
        { id }
      );
    }

    // Ensure creator relationship is preserved
    // Use admin user as fallback if creator doesn't exist (only if super admin exists)
    if (eventDetails.creatorId) {
      const fallbackCreatorId = await getOrCreateSuperAdminUser();
      await tx.run(
        `MATCH (e:Event {id: $id})
         OPTIONAL MATCH (creator:User {id: $creatorId})
         WITH e, creator, $fallbackCreatorId as fallbackCreatorId
         WITH e,
           CASE 
             WHEN creator IS NOT NULL THEN creator.id
             WHEN fallbackCreatorId IS NOT NULL THEN fallbackCreatorId
             ELSE null
           END as finalCreatorId
         WHERE finalCreatorId IS NOT NULL
         MATCH (finalCreator:User {id: finalCreatorId})
         MERGE (finalCreator)-[:CREATED]->(e)`,
        { id, creatorId: eventDetails.creatorId, fallbackCreatorId }
      );
    }

    // Remove all (Video)-[:IN]-(Bracket) for this event's brackets first, so recreated
    // bracket videos reflect form state (no duplicates, removed videos stay removed)
    await tx.run(
      `MATCH (e:Event {id: $id})<-[:IN]-(s:Section)-[:IN]-(b:Bracket)<-[r:IN]-(v:Video)
       DELETE r`,
      { id }
    );

    // Delete all existing sections and their relationships
    await tx.run(
      `MATCH (e:Event {id: $id})<-[:IN]-(s:Section)
       DETACH DELETE s`,
      { id }
    );

    // Commit transaction
    await tx.commit();
    await session.close();

    // Recreate sections, brackets, videos, and gallery
    await createSections(event.id, event.sections);
    await createBrackets(event.sections);
    await createBracketVideos(event.sections);
    await createSectionVideos(event.sections);
    await createGalleryPhotos(event.id, event.gallery);

    // Create section winners
    for (const section of event.sections) {
      if (section.winners && section.winners.length > 0) {
        const session = driver.session();
        try {
          for (const winner of section.winners) {
            const userId = await getUserIdFromUserSearchItem(winner);
            await session.run(
              `MATCH (s:Section {id: $sectionId})
               MERGE (u:User {id: $userId})
               MERGE (u)-[:WINNER]->(s)`,
              { sectionId: section.id, userId }
            );
          }
        } finally {
          await session.close();
        }
      }
    }

    // Create section judges
    for (const section of event.sections) {
      if (section.judges && section.judges.length > 0) {
        const session = driver.session();
        try {
          for (const judge of section.judges) {
            const userId = await getUserIdFromUserSearchItem(judge);
            await session.run(
              `MATCH (s:Section {id: $sectionId})
               MERGE (u:User {id: $userId})
               MERGE (u)-[:JUDGE]->(s)`,
              { sectionId: section.id, userId }
            );
          }
        } finally {
          await session.close();
        }
      }
    }

    return event;
  } catch (error) {
    await session.close();
    throw error;
  }
};

// Save event for user
/**
 * Cypher that keeps an event's country edges in step with its city.
 *
 * Country is modelled as a real (:Country) node, and every event carries a
 * DIRECT (:Event)-[:IN]->(:Country) edge redundantly with
 * (:Event)-[:IN]->(:City)-[:IN]->(:Country) — see
 * ~/.claude/plans/country-nodes.md, option B. The redundancy is what makes
 * "events in France" one uniform hop for events that have a city and those
 * that only know a country, but it only holds if every writer maintains it.
 *
 * Both writers (createEvent and updateEvent) therefore run this in the SAME
 * statement that sets the city, so the two cannot drift.
 *
 * Expects `e` and `c` in scope, and a $countryCode parameter (null when the
 * city has no real country, e.g. the `online`/`unknown` sentinels). The old
 * direct edge is deleted first so relocating an event to another country does
 * not leave it filed under both.
 */
const COUNTRY_EDGE_CYPHER = `
      WITH e, c
      OPTIONAL MATCH (e)-[oldCountry:IN]->(:Country)
      DELETE oldCountry
      WITH e, c
      FOREACH (_ IN CASE WHEN $countryCode IS NULL THEN [] ELSE [1] END |
        MERGE (k:Country {code: $countryCode})
        MERGE (c)-[:IN]->(k)
        MERGE (e)-[:IN]->(k)
      )`;

/**
 * The country code to file an event under, or null when it has none.
 *
 * Sentinel cities ("online", "unknown") have no real country, and a code the
 * static list does not know is rejected rather than guessed — an unknown
 * (:Country) node with no name would be worse than no edge.
 */
function countryCodeForCity(city: Pick<City, "countryCode">): string | null {
  const code = normalizeCountryCode(city.countryCode);
  return isValidCountryCode(code) ? code : null;
}

/**
 * The display label for a city read straight off a Neo4j record.
 *
 * Three city-scoped queries (events / workshops / sessions by city) built this
 * identical block by hand. They match on `(c:City {id: $cityId})`, so the city
 * always exists and no country fallback is needed here — unlike the /watch and
 * style-page queries, where the event may have only a country.
 */
function cityLabelFromRecord(record: {
  get: (key: string) => unknown;
}): string | undefined {
  const name = record.get("cityName");
  if (!name) return undefined;

  return formatCityDisplayLabel({
    name: name as string,
    region: (record.get("cityRegion") as string | null) ?? "",
    countryCode: (record.get("cityCountryCode") as string | null) ?? "",
  });
}


export async function saveEventForUser(userId: string, eventId: string) {
  const session = driver.session();
  try {
    await session.run(
      `
      MATCH (u:User {id: $userId})
      MATCH (e:Event {id: $eventId})
      MERGE (u)-[:SAVE]->(e)
      `,
      { userId, eventId }
    );
  } finally {
    await session.close();
  }
}

// Unsave event for user
export async function unsaveEventForUser(userId: string, eventId: string) {
  const session = driver.session();
  try {
    await session.run(
      `
      MATCH (u:User {id: $userId})-[r:SAVE]->(e:Event {id: $eventId})
      DELETE r
      `,
      { userId, eventId }
    );
  } finally {
    await session.close();
  }
}

// Check if event is saved by user
export async function isEventSavedByUser(userId: string, eventId: string) {
  const session = driver.session();
  try {
    const result = await session.run(
      `
      MATCH (u:User {id: $userId})-[r:SAVE]->(e:Event {id: $eventId})
      RETURN COUNT(r) > 0 AS saved
      `,
      { userId, eventId }
    );

    return result.records[0].get("saved");
  } finally {
    await session.close();
  }
}

// Toggle save event for user
// If SAVE relationship exists → delete it and return { saved: false }
// If not → create it with createdAt and return { saved: true }
export async function toggleSaveCypher(
  userId: string,
  eventId: string
): Promise<{ saved: boolean }> {
  const session = driver.session();
  try {
    // First, check if the relationship exists
    const checkResult = await session.run(
      `
      MATCH (u:User {id: $userId})-[r:SAVE]->(e:Event {id: $eventId})
      RETURN r
      `,
      { userId, eventId }
    );

    const relationshipExists = checkResult.records.length > 0;

    if (relationshipExists) {
      // Delete the relationship
      await session.run(
        `
        MATCH (u:User {id: $userId})-[r:SAVE]->(e:Event {id: $eventId})
        DELETE r
        `,
        { userId, eventId }
      );
      return { saved: false };
    } else {
      // Create the relationship with createdAt timestamp
      const createdAt = new Date().toISOString();
      await session.run(
        `
        MATCH (u:User {id: $userId})
        MATCH (e:Event {id: $eventId})
        MERGE (u)-[r:SAVE]->(e)
        ON CREATE SET r.createdAt = $createdAt
        `,
        { userId, eventId, createdAt }
      );
      return { saved: true };
    }
  } finally {
    await session.close();
  }
}

/**
 * Get all hidden events (for admin dashboard)
 * Returns event cards for all events with status = "hidden"
 */
export async function getHiddenEvents(): Promise<TEventCard[]> {
  const session = driver.session();

  try {
    // Get all hidden events
    const eventsResult = await session.run(
      `
      MATCH (e:Event)
      WHERE e.status = 'hidden'
      OPTIONAL MATCH (e)-[:IN]->(c:City)
      OPTIONAL MATCH (e)<-[:POSTER_OF]-(p:Image)
      WITH DISTINCT e, c, p,
           [label IN labels(e) WHERE label IN ['BattleEvent', 'CompetitionEvent', 'ClassEvent', 'WorkshopEvent', 'SessionEvent', 'PartyEvent', 'FestivalEvent', 'PerformanceEvent']] as eventTypeLabels
      RETURN e.id as eventId, 
             e.title as title,
             e.series as series,
             e.startDate as startDate,
             e.dates as dates,
             c.name as city, 
             c.id as cityId, 
             p.url as imageUrl,
             CASE 
               WHEN size(eventTypeLabels) > 0 THEN 
                 CASE eventTypeLabels[0]
                   WHEN 'BattleEvent' THEN 'Battle'
                   WHEN 'CompetitionEvent' THEN 'Competition'
                   WHEN 'ClassEvent' THEN 'Class'
                   WHEN 'WorkshopEvent' THEN 'Workshop'
                   WHEN 'SessionEvent' THEN 'Session'
                   WHEN 'PartyEvent' THEN 'Party'
                   WHEN 'FestivalEvent' THEN 'Festival'
                   WHEN 'PerformanceEvent' THEN 'Performance'
                   ELSE null
                 END
               ELSE null 
             END as eventType
      ORDER BY e.startDate ASC, e.createdAt ASC
      `,
      {}
    );

    // Get all styles for each hidden event
    const stylesResult = await session.run(
      `
      MATCH (e:Event)
      WHERE e.status = 'hidden'
      OPTIONAL MATCH (e)-[:STYLE]->(eventStyle:Style)
      OPTIONAL MATCH (e)<-[:IN]-(s:Section)-[:STYLE]->(sectionStyle:Style)
      OPTIONAL MATCH (e)<-[:IN]-(s2:Section)<-[:IN]-(v:Video)-[:STYLE]->(videoStyle:Style)
      OPTIONAL MATCH (e)<-[:IN]-(s3:Section)<-[:IN]-(b:Bracket)<-[:IN]-(bv:Video)-[:STYLE]->(bracketVideoStyle:Style)
      WITH e.id as eventId, 
           collect(DISTINCT eventStyle.name) as eventStyles,
           collect(DISTINCT sectionStyle.name) as sectionStyles,
           collect(DISTINCT videoStyle.name) as videoStyles,
           collect(DISTINCT bracketVideoStyle.name) as bracketVideoStyles
      WITH eventId, 
           [style IN eventStyles WHERE style IS NOT NULL] as filteredEventStyles,
           [style IN sectionStyles WHERE style IS NOT NULL] as filteredSectionStyles,
           [style IN videoStyles WHERE style IS NOT NULL] as filteredVideoStyles,
           [style IN bracketVideoStyles WHERE style IS NOT NULL] as filteredBracketVideoStyles
      RETURN eventId, 
             filteredEventStyles + filteredSectionStyles + filteredVideoStyles + filteredBracketVideoStyles as allStyles
      `,
      {}
    );

    // Create a map of eventId -> styles
    const stylesMap = new Map<string, string[]>();
    stylesResult.records.forEach((record) => {
      const eventId = record.get("eventId");
      const allStyles = (record.get("allStyles") || []) as unknown[];
      const uniqueStyles = normalizeStyleNames(
        allStyles.filter(
          (s): s is string => typeof s === "string" && s !== null
        ),
        { strict: false }
      );
      stylesMap.set(eventId, uniqueStyles);
    });

    // Combine event data with styles
    return eventsResult.records.map((record) => {
      const eventId = record.get("eventId");
      const startDate = record.get("startDate");
      const dates = record.get("dates");

      // Determine date to display
      let displayDate = "";
      if (startDate) {
        displayDate = startDate;
      } else if (dates) {
        try {
          const datesArray =
            typeof dates === "string" ? JSON.parse(dates) : dates;
          if (Array.isArray(datesArray) && datesArray.length > 0) {
            displayDate = datesArray[0].date || "";
          }
        } catch (error) {
          console.error("Error parsing dates array:", error);
        }
      }

      const eventType = record.get("eventType") as EventType | null;
      return {
        id: eventId,
        title: record.get("title"),
        series: record.get("series") ?? undefined,
        imageUrl: record.get("imageUrl"),
        date: displayDate,
        city: record.get("city") || "",
        cityId: record.get("cityId") ? String(record.get("cityId")) : undefined,
        styles: stylesMap.get(eventId) || [],
        eventType: eventType || undefined,
        status: "hidden" as const,
      };
    });
  } finally {
    await session.close();
  }
}

/**
 * Check if a user can access a hidden event
 * Returns true if user is creator, team member, moderator, or admin
 */
export async function canAccessHiddenEvent(
  eventId: string,
  userId: string,
  authLevel?: number
): Promise<boolean> {
  const session = driver.session();
  try {
    // Check if user is moderator or admin (authLevel >= 2)
    if (authLevel !== undefined && authLevel >= AUTH_LEVELS.MODERATOR) {
      return true;
    }

    // Check if user is creator or team member
    const result = await session.run(
      `
      MATCH (e:Event {id: $eventId})
      OPTIONAL MATCH (u:User {id: $userId})-[:CREATED]->(e)
      OPTIONAL MATCH (u)-[:TEAM_MEMBER]->(e)
      RETURN count(u) > 0 as canAccess
      `,
      { eventId, userId }
    );

    return result.records[0]?.get("canAccess") || false;
  } finally {
    await session.close();
  }
}

// Get all saved event IDs for a user
export async function getSavedEventIds(
  userId: string,
  authLevel?: number
): Promise<string[]> {
  const session = driver.session();
  try {
    // Check if user is moderator/admin
    const isModOrAdmin =
      authLevel !== undefined && authLevel >= AUTH_LEVELS.MODERATOR;

    // Get all saved events with their status
    const result = await session.run(
      `
      MATCH (u:User {id: $userId})-[r:SAVE]->(e:Event)
      OPTIONAL MATCH (creator:User {id: $userId})-[:CREATED]->(e)
      OPTIONAL MATCH (teamMember:User {id: $userId})-[:TEAM_MEMBER]->(e)
      WITH e, 
           (e.status = 'visible' OR e.status IS NULL) as isVisible,
           (creator IS NOT NULL) as isCreator,
           (teamMember IS NOT NULL) as isTeamMember
      WHERE isVisible OR isCreator OR isTeamMember OR $isModOrAdmin
      RETURN DISTINCT e.id as eventId
      `,
      {
        userId,
        isModOrAdmin: isModOrAdmin,
      }
    );

    return result.records.map((record) => record.get("eventId") as string);
  } finally {
    await session.close();
  }
}

/**
 * Get event cards for events created by a user
 * Includes hidden events (since user is the creator)
 */
export async function getUserCreatedEventCards(
  userId: string
): Promise<TEventCard[]> {
  const session = driver.session();

  try {
    // Get events created by user (including hidden ones)
    const eventsResult = await session.run(
      `
      MATCH (u:User {id: $userId})-[:CREATED]->(e:Event)
      OPTIONAL MATCH (e)-[:IN]->(c:City)
      OPTIONAL MATCH (e)<-[:POSTER_OF]-(p:Image)
      WITH DISTINCT e, c, p,
           [label IN labels(e) WHERE label IN ['BattleEvent', 'CompetitionEvent', 'ClassEvent', 'WorkshopEvent', 'SessionEvent', 'PartyEvent', 'FestivalEvent', 'PerformanceEvent']] as eventTypeLabels
      RETURN e.id as eventId, 
             e.title as title,
             e.series as series,
             e.startDate as startDate,
             e.dates as dates,
             e.status as status,
             c.name as city, 
             c.id as cityId, 
             p.url as imageUrl,
             CASE 
               WHEN size(eventTypeLabels) > 0 THEN 
                 CASE eventTypeLabels[0]
                   WHEN 'BattleEvent' THEN 'Battle'
                   WHEN 'CompetitionEvent' THEN 'Competition'
                   WHEN 'ClassEvent' THEN 'Class'
                   WHEN 'WorkshopEvent' THEN 'Workshop'
                   WHEN 'SessionEvent' THEN 'Session'
                   WHEN 'PartyEvent' THEN 'Party'
                   WHEN 'FestivalEvent' THEN 'Festival'
                   WHEN 'PerformanceEvent' THEN 'Performance'
                   ELSE null
                 END
               ELSE null 
             END as eventType
      ORDER BY e.startDate ASC, e.createdAt ASC
      `,
      { userId }
    );

    // Get all styles for each event
    const stylesResult = await session.run(
      `
      MATCH (u:User {id: $userId})-[:CREATED]->(e:Event)
      OPTIONAL MATCH (e)-[:STYLE]->(eventStyle:Style)
      OPTIONAL MATCH (e)<-[:IN]-(s:Section)-[:STYLE]->(sectionStyle:Style)
      OPTIONAL MATCH (e)<-[:IN]-(s2:Section)<-[:IN]-(v:Video)-[:STYLE]->(videoStyle:Style)
      OPTIONAL MATCH (e)<-[:IN]-(s3:Section)<-[:IN]-(b:Bracket)<-[:IN]-(bv:Video)-[:STYLE]->(bracketVideoStyle:Style)
      WITH e.id as eventId, 
           collect(DISTINCT eventStyle.name) as eventStyles,
           collect(DISTINCT sectionStyle.name) as sectionStyles,
           collect(DISTINCT videoStyle.name) as videoStyles,
           collect(DISTINCT bracketVideoStyle.name) as bracketVideoStyles
      WITH eventId, 
           [style IN eventStyles WHERE style IS NOT NULL] as filteredEventStyles,
           [style IN sectionStyles WHERE style IS NOT NULL] as filteredSectionStyles,
           [style IN videoStyles WHERE style IS NOT NULL] as filteredVideoStyles,
           [style IN bracketVideoStyles WHERE style IS NOT NULL] as filteredBracketVideoStyles
      RETURN eventId, 
             filteredEventStyles + filteredSectionStyles + filteredVideoStyles + filteredBracketVideoStyles as allStyles
      `,
      { userId }
    );

    // Create a map of eventId -> styles
    const stylesMap = new Map<string, string[]>();
    stylesResult.records.forEach((record) => {
      const eventId = record.get("eventId");
      const allStyles = (record.get("allStyles") || []) as unknown[];
      const uniqueStyles = normalizeStyleNames(
        allStyles.filter(
          (s): s is string => typeof s === "string" && s !== null
        ),
        { strict: false }
      );
      stylesMap.set(eventId, uniqueStyles);
    });

    // Combine event data with styles
    return eventsResult.records.map((record) => {
      const eventId = record.get("eventId");
      const startDate = record.get("startDate");
      const dates = record.get("dates");

      // Determine date to display
      let displayDate = "";
      if (startDate) {
        displayDate = startDate;
      } else if (dates) {
        try {
          const datesArray =
            typeof dates === "string" ? JSON.parse(dates) : dates;
          if (Array.isArray(datesArray) && datesArray.length > 0) {
            displayDate = datesArray[0].date || "";
          }
        } catch (error) {
          console.error("Error parsing dates array:", error);
        }
      }

      const eventType = record.get("eventType") as EventType | null;
      return {
        id: eventId,
        title: record.get("title"),
        series: record.get("series") ?? undefined,
        imageUrl: record.get("imageUrl"),
        date: displayDate,
        city: record.get("city") || "",
        cityId: record.get("cityId") ? String(record.get("cityId")) : undefined,
        styles: stylesMap.get(eventId) || [],
        eventType: eventType || undefined,
        status: (record.get("status") as "hidden" | "visible") || "visible",
      };
    });
  } finally {
    await session.close();
  }
}

// Get all saved events for a user with full EventCard data
export async function getSavedEventsForUser(
  userId: string,
  authLevel?: number
): Promise<TEventCard[]> {
  const session = driver.session();

  try {
    // Check if user is moderator/admin
    const isModOrAdmin =
      authLevel !== undefined && authLevel >= AUTH_LEVELS.MODERATOR;

    // Get saved events with basic info, filtering hidden events unless user is authorized
    const eventsResult = await session.run(
      `
      MATCH (u:User {id: $userId})-[r:SAVE]->(e:Event)
      OPTIONAL MATCH (creator:User {id: $userId})-[:CREATED]->(e)
      OPTIONAL MATCH (teamMember:User {id: $userId})-[:TEAM_MEMBER]->(e)
      WITH e, r,
           (e.status = 'visible' OR e.status IS NULL) as isVisible,
           (creator IS NOT NULL) as isCreator,
           (teamMember IS NOT NULL) as isTeamMember
      WHERE isVisible OR isCreator OR isTeamMember OR $isModOrAdmin
      OPTIONAL MATCH (e)-[:IN]->(c:City)
      OPTIONAL MATCH (e)<-[:POSTER_OF]-(p:Image)
      WITH DISTINCT e, c, p, r.createdAt as savedAt,
           [label IN labels(e) WHERE label IN ['BattleEvent', 'CompetitionEvent', 'ClassEvent', 'WorkshopEvent', 'SessionEvent', 'PartyEvent', 'FestivalEvent', 'PerformanceEvent']] as eventTypeLabels
      RETURN e.id as eventId, 
             e.title as title,
             e.series as series,
             e.startDate as startDate,
             e.dates as dates,
             c.name as city, 
             c.id as cityId, 
             p.url as imageUrl,
             CASE 
               WHEN size(eventTypeLabels) > 0 THEN 
                 CASE eventTypeLabels[0]
                   WHEN 'BattleEvent' THEN 'Battle'
                   WHEN 'CompetitionEvent' THEN 'Competition'
                   WHEN 'ClassEvent' THEN 'Class'
                   WHEN 'WorkshopEvent' THEN 'Workshop'
                   WHEN 'SessionEvent' THEN 'Session'
                   WHEN 'PartyEvent' THEN 'Party'
                   WHEN 'FestivalEvent' THEN 'Festival'
                   WHEN 'PerformanceEvent' THEN 'Performance'
                   ELSE null
                 END
               ELSE null 
             END as eventType
      ORDER BY e.startDate ASC, e.createdAt ASC
      `,
      {
        userId,
        isModOrAdmin: isModOrAdmin,
      }
    );

    // Get all styles for each saved event (from event, sections, and videos)
    // Only include events that user can access (visible or authorized)
    const stylesResult = await session.run(
      `
      MATCH (u:User {id: $userId})-[r:SAVE]->(e:Event)
      OPTIONAL MATCH (creator:User {id: $userId})-[:CREATED]->(e)
      OPTIONAL MATCH (teamMember:User {id: $userId})-[:TEAM_MEMBER]->(e)
      WITH e,
           (e.status = 'visible' OR e.status IS NULL) as isVisible,
           (creator IS NOT NULL) as isCreator,
           (teamMember IS NOT NULL) as isTeamMember
      WHERE isVisible OR isCreator OR isTeamMember OR $isModOrAdmin
      OPTIONAL MATCH (e)-[:STYLE]->(eventStyle:Style)
      OPTIONAL MATCH (e)<-[:IN]-(s:Section)-[:STYLE]->(sectionStyle:Style)
      OPTIONAL MATCH (e)<-[:IN]-(s2:Section)<-[:IN]-(v:Video)-[:STYLE]->(videoStyle:Style)
      OPTIONAL MATCH (e)<-[:IN]-(s3:Section)<-[:IN]-(b:Bracket)<-[:IN]-(bv:Video)-[:STYLE]->(bracketVideoStyle:Style)
      WITH e.id as eventId, 
           collect(DISTINCT eventStyle.name) as eventStyles,
           collect(DISTINCT sectionStyle.name) as sectionStyles,
           collect(DISTINCT videoStyle.name) as videoStyles,
           collect(DISTINCT bracketVideoStyle.name) as bracketVideoStyles
      WITH eventId, 
           [style IN eventStyles WHERE style IS NOT NULL] as filteredEventStyles,
           [style IN sectionStyles WHERE style IS NOT NULL] as filteredSectionStyles,
           [style IN videoStyles WHERE style IS NOT NULL] as filteredVideoStyles,
           [style IN bracketVideoStyles WHERE style IS NOT NULL] as filteredBracketVideoStyles
      RETURN eventId, 
             filteredEventStyles + filteredSectionStyles + filteredVideoStyles + filteredBracketVideoStyles as allStyles
      `,
      { userId, isModOrAdmin: isModOrAdmin }
    );

    // Create a map of eventId -> styles
    const stylesMap = new Map<string, string[]>();
    stylesResult.records.forEach((record) => {
      const eventId = record.get("eventId");
      const allStyles = (record.get("allStyles") || []) as unknown[];
      // Remove duplicates and filter out nulls
      const uniqueStyles = normalizeStyleNames(
        allStyles.filter(
          (s): s is string => typeof s === "string" && s !== null
        ),
        { strict: false }
      );
      stylesMap.set(eventId, uniqueStyles);
    });

    // Combine event data with styles
    return eventsResult.records.map((record) => {
      const eventId = record.get("eventId");
      const startDate = record.get("startDate");
      const dates = record.get("dates");

      // Determine date to display
      let displayDate = "";
      if (startDate) {
        displayDate = startDate;
      } else if (dates) {
        try {
          const datesArray =
            typeof dates === "string" ? JSON.parse(dates) : dates;
          if (Array.isArray(datesArray) && datesArray.length > 0) {
            displayDate = datesArray[0].date || "";
          }
        } catch (error) {
          console.error("Error parsing dates array:", error);
        }
      }

      const eventType = record.get("eventType") as EventType | null;
      return {
        id: eventId,
        title: record.get("title"),
        series: record.get("series") ?? undefined,
        imageUrl: record.get("imageUrl"),
        date: displayDate,
        city: record.get("city") || "",
        cityId: record.get("cityId") ? String(record.get("cityId")) : undefined,
        styles: stylesMap.get(eventId) || [],
        eventType: eventType || undefined,
      };
    });
  } finally {
    await session.close();
  }
}

// City helper functions for Neo4j operations

/**
 * Search Neo4j for cities matching keyword (name, region)
 * Uses text matching with indexes on name and region
 */
export async function searchCitiesInNeo4j(keyword: string): Promise<City[]> {
  const session = driver.session();

  try {
    const result = await session.run(
      `MATCH (c:City)
       WHERE toLower(c.name) CONTAINS toLower($keyword)
          OR toLower(c.region) CONTAINS toLower($keyword)
       RETURN c.id as id, c.name as name, c.region as region,
              c.countryCode as countryCode, c.timezone as timezone,
              c.latitude as latitude, c.longitude as longitude
       ORDER BY c.name ASC
       LIMIT 5`,
      { keyword }
    );

    return result.records.map((record) => ({
      id: String(record.get("id")),
      name: record.get("name") as string,
      region: record.get("region") || "",
      countryCode: record.get("countryCode") || "",
      timezone: record.get("timezone") || undefined,
      latitude: record.get("latitude")
        ? Number(record.get("latitude"))
        : undefined,
      longitude: record.get("longitude")
        ? Number(record.get("longitude"))
        : undefined,
    }));
  } catch (error) {
    console.error("Error searching cities in Neo4j:", error);
    return [];
  } finally {
    await session.close();
  }
}

/**
 * Get city from Neo4j by place_id
 * Returns stored data including timezone and coordinates
 */
export async function getCityFromNeo4j(placeId: string): Promise<City | null> {
  const session = driver.session();

  try {
    const result = await session.run(
      `MATCH (c:City {id: $placeId})
       RETURN c.id as id, c.name as name, c.region as region,
              c.countryCode as countryCode, c.timezone as timezone,
              c.latitude as latitude, c.longitude as longitude`,
      { placeId }
    );

    if (result.records.length === 0) {
      return null;
    }

    const record = result.records[0];
    return {
      id: String(record.get("id")),
      name: record.get("name") as string,
      region: record.get("region") || "",
      countryCode: record.get("countryCode") || "",
      timezone: record.get("timezone") || undefined,
      latitude: record.get("latitude")
        ? Number(record.get("latitude"))
        : undefined,
      longitude: record.get("longitude")
        ? Number(record.get("longitude"))
        : undefined,
    };
  } catch (error) {
    console.error(`Error fetching city from Neo4j: ${placeId}`, error);
    return null;
  } finally {
    await session.close();
  }
}

/**
 * Store/update city data in Neo4j
 * Stores: id, name, region, countryCode, latitude, longitude, timezone
 */
export async function storeCityData(cityData: City): Promise<void> {
  const session = driver.session();
  const citySlug = cityData.slug || generateCitySlug(cityData);

  try {
    await session.run(
      `MERGE (c:City {id: $id})
       ON CREATE SET
         c.name = $name,
         c.region = $region,
         c.countryCode = $countryCode,
         c.latitude = $latitude,
         c.longitude = $longitude,
         c.timezone = $timezone,
         c.slug = $slug
       ON MATCH SET
         c.name = $name,
         c.region = $region,
         c.countryCode = $countryCode,
         c.latitude = $latitude,
         c.longitude = $longitude,
         c.timezone = $timezone,
         c.slug = $slug`,
      {
        id: cityData.id,
        name: cityData.name,
        region: cityData.region || "",
        countryCode: cityData.countryCode || "",
        latitude: cityData.latitude ?? null,
        longitude: cityData.longitude ?? null,
        timezone: cityData.timezone || null,
        slug: citySlug,
      }
    );
  } catch (error) {
    console.error("Error storing city data in Neo4j:", error);
    throw error;
  } finally {
    await session.close();
  }
}

// Types and interfaces for style, city, and calendar data
export interface StyleData {
  styleName: string;
  events: TEventCard[];
  cityFilteredEvents?: TEventCard[];
  sections: Array<{
    id: string;
    title: string;
    eventId: string;
    eventTitle: string;
  }>;
  videos: Array<{
    video: Video;
    eventId: string;
    eventTitle: string;
    sectionId: string;
    sectionTitle: string;
  }>;
  users: Array<{
    id: string;
    displayName: string;
    username: string;
    image?: string;
    styles: string[];
  }>;
  cityFilteredUsers?: Array<{
    id: string;
    displayName: string;
    username: string;
    image?: string;
    styles: string[];
  }>;
}

export interface CityData {
  city: City;
  events: TEventCard[];
  users: Array<{
    id: string;
    displayName: string;
    username: string;
    image?: string;
    styles?: string[];
  }>;
}

export interface CalendarEventData {
  id: string;
  title: string;
  startDate?: string; // Kept for backward compatibility, prefer dates[0].date
  startTime?: string; // Kept for backward compatibility, prefer dates[0].startTime
  endTime?: string; // Kept for backward compatibility, prefer dates[0].endTime
  dates?: Array<{
    date: string;
    startTime?: string;
    endTime?: string;
  }>;
  eventType?: EventType;
  location?: string;
  cityName?: string;
  poster?: {
    id: string;
    title: string;
    url: string;
    type: string;
  } | null;
  styles: string[];
}

export interface CalendarWorkshopData {
  id: string;
  title: string;
  startDate: string;
  startTime?: string;
  endTime?: string;
  poster?: {
    id: string;
    title: string;
    url: string;
    type: string;
  } | null;
  styles: string[];
}

export interface CalendarSessionData {
  id: string;
  title: string;
  dates: string; // JSON string of dates array
  poster?: {
    id: string;
    title: string;
    url: string;
    type: string;
  } | null;
  styles: string[];
}

export interface CityScheduleData {
  events: CalendarEventData[];
  workshops: CalendarWorkshopData[];
  sessions: CalendarSessionData[];
}

export const getStyleData = async (
  styleName: string,
  cityId?: string
): Promise<StyleData | null> => {
  const session = driver.session();

  try {
    const canonicalStyleName = resolveCanonicalStyleName(styleName);
    if (!canonicalStyleName) {
      await session.close();
      return null;
    }

    // Check if style exists
    const styleCheckResult = await session.run(
      `MATCH (s:Style {name: $styleName})
       RETURN s.name as styleName`,
      { styleName: canonicalStyleName }
    );

    if (styleCheckResult.records.length === 0) {
      return null;
    }

    // Get events with this style (from sections or videos)
    const eventsResult = await session.run(
      `MATCH (style:Style {name: $styleName})
       OPTIONAL MATCH (style)<-[:STYLE]-(s:Section)-[:IN]->(e:Event)
       OPTIONAL MATCH (style)<-[:STYLE]-(v:Video)-[:IN]->(s2:Section)-[:IN]->(e2:Event)
       OPTIONAL MATCH (style)<-[:STYLE]-(v2:Video)-[:IN]->(b:Bracket)-[:IN]->(s3:Section)-[:IN]->(e3:Event)
       WITH collect(DISTINCT e) as events1, collect(DISTINCT e2) as events2, collect(DISTINCT e3) as events3
       WITH [event IN events1 + events2 + events3 WHERE event IS NOT NULL] as allEvents
       UNWIND allEvents as event
       WITH DISTINCT event
       WHERE (event.status = 'visible' OR event.status IS NULL)
         AND event.startDate IS NOT NULL
      // OPTIONAL, plus the country: a required city excluded country-only
      // events from style pages entirely. The city-FILTERED variant below
      // still requires one, correctly — you cannot filter by a city an event
      // does not have.
      OPTIONAL MATCH (event)-[:IN]->(c:City)
      OPTIONAL MATCH (event)-[:IN]->(k:Country)
      OPTIONAL MATCH (poster:Image)-[:POSTER_OF]->(event)
      WITH event, c, k, poster,
           [label IN labels(event) WHERE label IN ['BattleEvent', 'CompetitionEvent', 'ClassEvent', 'WorkshopEvent', 'SessionEvent', 'PartyEvent', 'FestivalEvent', 'PerformanceEvent']] as eventTypeLabels
      RETURN event.id as eventId, event.title as title, event.series as series, event.startDate as date, coalesce(c.name, k.name) as city, c.id as cityId, poster.url as imageUrl,
             CASE 
               WHEN size(eventTypeLabels) > 0 THEN 
                 CASE eventTypeLabels[0]
                   WHEN 'BattleEvent' THEN 'Battle'
                   WHEN 'CompetitionEvent' THEN 'Competition'
                   WHEN 'ClassEvent' THEN 'Class'
                   WHEN 'WorkshopEvent' THEN 'Workshop'
                   WHEN 'SessionEvent' THEN 'Session'
                   WHEN 'PartyEvent' THEN 'Party'
                   WHEN 'FestivalEvent' THEN 'Festival'
                   WHEN 'PerformanceEvent' THEN 'Performance'
                   ELSE null
                 END
               ELSE null 
             END as eventType
      ORDER BY event.startDate DESC`,
      { styleName: canonicalStyleName }
    );

    // Get sections with this style
    const sectionsResult = await session.run(
      `MATCH (style:Style {name: $styleName})<-[:STYLE]-(s:Section)-[:IN]->(e:Event)
       WHERE (e.status = 'visible' OR e.status IS NULL)
       RETURN s.id as sectionId, s.title as sectionTitle, e.id as eventId, e.title as eventTitle
      ORDER BY e.startDate DESC, s.title`,
      { styleName: canonicalStyleName }
    );

    // Get videos with this style (from sections and brackets)
    const videosResult = await session.run(
      `MATCH (style:Style {name: $styleName})<-[:STYLE]-(v:Video)
       OPTIONAL MATCH (v)-[:IN]->(s:Section)-[:IN]->(e:Event)
       OPTIONAL MATCH (v)-[:IN]->(b:Bracket)-[:IN]->(s2:Section)-[:IN]->(e2:Event)
       WITH v, 
            COALESCE(s, s2) as section,
            COALESCE(e, e2) as event
       WHERE section IS NOT NULL AND event IS NOT NULL AND (event.status = 'visible' OR event.status IS NULL)
       RETURN v.id as videoId, v.title as videoTitle, v.src as videoSrc,
              section.id as sectionId, section.title as sectionTitle,
              event.id as eventId, event.title as eventTitle
      ORDER BY event.startDate DESC, section.title, v.title`,
      { styleName: canonicalStyleName }
    );

    // Get all styles for each event
    const eventStylesResult = await session.run(
      `MATCH (style:Style {name: $styleName})
       OPTIONAL MATCH (style)<-[:STYLE]-(s:Section)-[:IN]->(e:Event)
       OPTIONAL MATCH (style)<-[:STYLE]-(v:Video)-[:IN]->(s2:Section)-[:IN]->(e2:Event)
       OPTIONAL MATCH (style)<-[:STYLE]-(v2:Video)-[:IN]->(b:Bracket)-[:IN]->(s3:Section)-[:IN]->(e3:Event)
       WITH collect(DISTINCT e) as events1, collect(DISTINCT e2) as events2, collect(DISTINCT e3) as events3
       WITH [event IN events1 + events2 + events3 WHERE event IS NOT NULL] as allEvents
       UNWIND allEvents as event
       WITH DISTINCT event
       OPTIONAL MATCH (event)<-[:IN]-(s:Section)-[:STYLE]->(sectionStyle:Style)
       OPTIONAL MATCH (event)<-[:IN]-(s2:Section)<-[:IN]-(v:Video)-[:STYLE]->(videoStyle:Style)
       OPTIONAL MATCH (event)<-[:IN]-(s3:Section)<-[:IN]-(b:Bracket)<-[:IN]-(bv:Video)-[:STYLE]->(bracketVideoStyle:Style)
       WITH event.id as eventId,
            collect(DISTINCT sectionStyle.name) as sectionStyles,
            collect(DISTINCT videoStyle.name) as videoStyles,
            collect(DISTINCT bracketVideoStyle.name) as bracketVideoStyles
       WITH eventId,
            [style IN sectionStyles WHERE style IS NOT NULL] as filteredSectionStyles,
            [style IN videoStyles WHERE style IS NOT NULL] as filteredVideoStyles,
            [style IN bracketVideoStyles WHERE style IS NOT NULL] as filteredBracketVideoStyles
       RETURN eventId,
              filteredSectionStyles + filteredVideoStyles + filteredBracketVideoStyles as allStyles`,
      { styleName: canonicalStyleName }
    );

    // Create styles map for events
    const eventStylesMap = new Map<string, string[]>();
    eventStylesResult.records.forEach((record) => {
      const eventId = record.get("eventId");
      const allStyles = (record.get("allStyles") || []) as unknown[];
      const uniqueStyles = normalizeStyleNames(
        allStyles.filter(
          (s): s is string => typeof s === "string" && s !== null
        ),
        { strict: false }
      );
      eventStylesMap.set(eventId, uniqueStyles);
    });

    // Get video styles
    const videoStylesResult = await session.run(
      `MATCH (style:Style {name: $styleName})<-[:STYLE]-(v:Video)
       OPTIONAL MATCH (v)-[:STYLE]->(vs:Style)
       OPTIONAL MATCH (v)-[:IN]->(s:Section)-[:IN]->(e:Event)
       OPTIONAL MATCH (v)-[:IN]->(b:Bracket)-[:IN]->(s2:Section)-[:IN]->(e2:Event)
       WITH v, 
            COALESCE(s, s2) as section,
            COALESCE(e, e2) as event,
            collect(DISTINCT vs.name) as videoStyles
       WHERE section IS NOT NULL AND event IS NOT NULL
       RETURN v.id as videoId, 
              [style IN videoStyles WHERE style IS NOT NULL] as styles`,
      { styleName: canonicalStyleName }
    );

    const videoStylesMap = new Map<string, string[]>();
    videoStylesResult.records.forEach((record) => {
      const videoId = record.get("videoId");
      const styles = normalizeStyleNames(
        (record.get("styles") || []) as string[],
        { strict: false }
      );
      videoStylesMap.set(videoId, styles);
    });

    // Get tagged users for videos
    const videoUsersResult = await session.run(
      `MATCH (style:Style {name: $styleName})<-[:STYLE]-(v:Video)<-[:IN]-(u:User)
       RETURN v.id as videoId, collect(DISTINCT {
         id: u.id,
         displayName: u.displayName,
         username: u.username,
         avatar: u.avatar,
         image: u.image
       }) as taggedUsers`,
      { styleName: canonicalStyleName }
    );

    const videoUsersMap = new Map<string, UserSearchItem[]>();
    videoUsersResult.records.forEach((record) => {
      const videoId = record.get("videoId");
      const taggedUsers = record.get("taggedUsers") || [];
      videoUsersMap.set(videoId, taggedUsers);
    });

    // Get users with this style (users who have STYLE relationship)
    const usersResult = await session.run(
      `MATCH (style:Style {name: $styleName})<-[:STYLE]-(u:User)
       OPTIONAL MATCH (u)-[:STYLE]->(s:Style)
       RETURN u.id as id, u.displayName as displayName, u.username as username,
              u.image as image, collect(DISTINCT s.name) as styles
      ORDER BY u.displayName ASC, u.username ASC`,
      { styleName: canonicalStyleName }
    );

    // Get city-filtered events with this style (if cityId is provided)
    let cityFilteredEventsResult: Awaited<
      ReturnType<typeof session.run>
    > | null = null;
    let cityFilteredEventStylesResult: Awaited<
      ReturnType<typeof session.run>
    > | null = null;
    if (cityId !== undefined) {
      cityFilteredEventsResult = await session.run(
        `MATCH (style:Style {name: $styleName})
         OPTIONAL MATCH (style)<-[:STYLE]-(s:Section)-[:IN]->(e:Event)-[:IN]->(c:City {id: $cityId})
         OPTIONAL MATCH (style)<-[:STYLE]-(v:Video)-[:IN]->(s2:Section)-[:IN]->(e2:Event)-[:IN]->(c2:City {id: $cityId})
         OPTIONAL MATCH (style)<-[:STYLE]-(v2:Video)-[:IN]->(b:Bracket)-[:IN]->(s3:Section)-[:IN]->(e3:Event)-[:IN]->(c3:City {id: $cityId})
         WITH collect(DISTINCT e) as events1, collect(DISTINCT e2) as events2, collect(DISTINCT e3) as events3
         WITH [event IN events1 + events2 + events3 WHERE event IS NOT NULL] as allEvents
         UNWIND allEvents as event
         WITH DISTINCT event
         WHERE (event.status = 'visible' OR event.status IS NULL)
           AND event.startDate IS NOT NULL
         MATCH (event)-[:IN]->(c:City)
         OPTIONAL MATCH (poster:Image)-[:POSTER_OF]->(event)
         WITH event, c, poster,
              [label IN labels(event) WHERE label IN ['BattleEvent', 'CompetitionEvent', 'ClassEvent', 'WorkshopEvent', 'SessionEvent', 'PartyEvent', 'FestivalEvent', 'PerformanceEvent']] as eventTypeLabels
         RETURN event.id as eventId, event.title as title, event.series as series, event.startDate as date, c.name as city, c.id as cityId, poster.url as imageUrl,
                CASE 
                  WHEN size(eventTypeLabels) > 0 THEN 
                    CASE eventTypeLabels[0]
                      WHEN 'BattleEvent' THEN 'Battle'
                      WHEN 'CompetitionEvent' THEN 'Competition'
                      WHEN 'ClassEvent' THEN 'Class'
                      WHEN 'WorkshopEvent' THEN 'Workshop'
                      WHEN 'SessionEvent' THEN 'Session'
                      WHEN 'PartyEvent' THEN 'Party'
                      WHEN 'FestivalEvent' THEN 'Festival'
                      WHEN 'PerformanceEvent' THEN 'Performance'
                      ELSE null
                    END
                  ELSE null 
                END as eventType
         ORDER BY event.startDate DESC`,
        { styleName: canonicalStyleName, cityId }
      );

      // Get all styles for city-filtered events
      cityFilteredEventStylesResult = await session.run(
        `MATCH (style:Style {name: $styleName})
         OPTIONAL MATCH (style)<-[:STYLE]-(s:Section)-[:IN]->(e:Event)-[:IN]->(c:City {id: $cityId})
         OPTIONAL MATCH (style)<-[:STYLE]-(v:Video)-[:IN]->(s2:Section)-[:IN]->(e2:Event)-[:IN]->(c2:City {id: $cityId})
         OPTIONAL MATCH (style)<-[:STYLE]-(v2:Video)-[:IN]->(b:Bracket)-[:IN]->(s3:Section)-[:IN]->(e3:Event)-[:IN]->(c3:City {id: $cityId})
         WITH collect(DISTINCT e) as events1, collect(DISTINCT e2) as events2, collect(DISTINCT e3) as events3
         WITH [event IN events1 + events2 + events3 WHERE event IS NOT NULL] as allEvents
         UNWIND allEvents as event
         WITH DISTINCT event
         WHERE (event.status = 'visible' OR event.status IS NULL)
         OPTIONAL MATCH (event)<-[:IN]-(s:Section)-[:STYLE]->(sectionStyle:Style)
         OPTIONAL MATCH (event)<-[:IN]-(s2:Section)<-[:IN]-(v:Video)-[:STYLE]->(videoStyle:Style)
         OPTIONAL MATCH (event)<-[:IN]-(s3:Section)<-[:IN]-(b:Bracket)<-[:IN]-(bv:Video)-[:STYLE]->(bracketVideoStyle:Style)
         WITH event.id as eventId,
              collect(DISTINCT sectionStyle.name) as sectionStyles,
              collect(DISTINCT videoStyle.name) as videoStyles,
              collect(DISTINCT bracketVideoStyle.name) as bracketVideoStyles
         WITH eventId,
              [style IN sectionStyles WHERE style IS NOT NULL] as filteredSectionStyles,
              [style IN videoStyles WHERE style IS NOT NULL] as filteredVideoStyles,
              [style IN bracketVideoStyles WHERE style IS NOT NULL] as filteredBracketVideoStyles
         RETURN eventId,
                filteredSectionStyles + filteredVideoStyles + filteredBracketVideoStyles as allStyles`,
        { styleName: canonicalStyleName, cityId }
      );
    }

    // Get city-filtered users with this style (if cityId is provided)
    let cityFilteredUsersResult: Awaited<
      ReturnType<typeof session.run>
    > | null = null;
    if (cityId !== undefined) {
      cityFilteredUsersResult = await session.run(
        `MATCH (style:Style {name: $styleName})<-[:STYLE]-(u:User)-[:LOCATED_IN]->(c:City {id: $cityId})
         OPTIONAL MATCH (u)-[:STYLE]->(s:Style)
         RETURN u.id as id, u.displayName as displayName, u.username as username,
                u.image as image, collect(DISTINCT s.name) as styles
         ORDER BY u.displayName ASC, u.username ASC`,
        { styleName: canonicalStyleName, cityId }
      );
    }

    await session.close();

    // Build events array - filter out events without required fields
    const events: TEventCard[] = eventsResult.records
      .filter((record) => {
        const date = record.get("date");
        const city = record.get("city");
        return date != null && city != null;
      })
      .map((record) => {
        const eventId = record.get("eventId");
        const date = record.get("date");
        const city = record.get("city");
        return {
          id: eventId,
          title: record.get("title"),
          series: record.get("series") ?? undefined,
          imageUrl: record.get("imageUrl"),
          date: date as string,
          city: city as string,
          cityId: record.get("cityId")
            ? String(record.get("cityId"))
            : undefined,
          styles: eventStylesMap.get(eventId) || [],
          eventType: record.get("eventType") as EventType | undefined,
        };
      });

    // Build sections array
    const sections = sectionsResult.records.map((record) => ({
      id: record.get("sectionId"),
      title: record.get("sectionTitle"),
      eventId: record.get("eventId"),
      eventTitle: record.get("eventTitle"),
    }));

    // Build videos array
    const videos = videosResult.records.map((record) => ({
      video: {
        id: record.get("videoId"),
        title: record.get("videoTitle"),
        src: record.get("videoSrc"),
        taggedUsers: videoUsersMap.get(record.get("videoId")) || [],
        styles: videoStylesMap.get(record.get("videoId")) || [],
        type: "battle", // Default type - should be determined from video node labels
      } as Video,
      eventId: record.get("eventId"),
      eventTitle: record.get("eventTitle"),
      sectionId: record.get("sectionId"),
      sectionTitle: record.get("sectionTitle"),
    }));

    // Build users array
    const users = usersResult.records.map((record) => ({
      id: record.get("id"),
      displayName: record.get("displayName") || "",
      username: record.get("username") || "",
      image: record.get("image"),
      styles: normalizeStyleNames(
        (record.get("styles") || []).filter(
          (s: unknown): s is string =>
            s !== null && s !== undefined && typeof s === "string"
        ) as string[],
        { strict: false }
      ),
    }));

    // Build city-filtered events array (if cityId was provided)
    let cityFilteredEvents: TEventCard[] = [];
    if (cityFilteredEventsResult && cityFilteredEventStylesResult) {
      // Create styles map for city-filtered events
      const cityFilteredEventStylesMap = new Map<string, string[]>();
      cityFilteredEventStylesResult.records.forEach(
        (record: Neo4jResultRecord) => {
          const eventId = record.get("eventId");
          const allStyles = (record.get("allStyles") || []) as unknown[];
          const uniqueStyles = normalizeStyleNames(
            allStyles.filter(
              (s): s is string => typeof s === "string" && s !== null
            ),
            { strict: false }
          );
          cityFilteredEventStylesMap.set(eventId, uniqueStyles);
        }
      );

      cityFilteredEvents = cityFilteredEventsResult.records
        .filter((record: Neo4jResultRecord) => {
          const date = record.get("date");
          const city = record.get("city");
          return date != null && city != null;
        })
        .map((record: Neo4jResultRecord) => {
          const eventId = record.get("eventId");
          const date = record.get("date");
          const city = record.get("city");
          return {
            id: eventId,
            title: record.get("title"),
            series: record.get("series") ?? undefined,
            imageUrl: record.get("imageUrl"),
            date: date as string,
            city: city as string,
            cityId: record.get("cityId")
              ? String(record.get("cityId"))
              : undefined,
            styles: cityFilteredEventStylesMap.get(eventId) || [],
            eventType: record.get("eventType") as EventType | undefined,
          };
        });
    }

    // Build city-filtered users array (if cityId was provided)
    let cityFilteredUsers: Array<{
      id: string;
      displayName: string;
      username: string;
      image?: string;
      styles: string[];
    }> = [];
    if (cityFilteredUsersResult) {
      cityFilteredUsers = cityFilteredUsersResult.records.map(
        (record: Neo4jResultRecord) => ({
          id: record.get("id"),
          displayName: record.get("displayName") || "",
          username: record.get("username") || "",
          image: record.get("image"),
          styles: normalizeStyleNames(
            (record.get("styles") || []).filter(
              (s: unknown): s is string =>
                s !== null && s !== undefined && typeof s === "string"
            ) as string[],
            { strict: false }
          ),
        })
      );
    }

    return {
      styleName: canonicalStyleName,
      events,
      cityFilteredEvents:
        cityFilteredEvents.length > 0 ? cityFilteredEvents : undefined,
      sections,
      videos,
      users,
      cityFilteredUsers:
        cityFilteredUsers.length > 0 ? cityFilteredUsers : undefined,
    };
  } catch (error) {
    console.error("Error fetching style data:", error);
    await session.close();
    return null;
  }
};

export const getAllStyles = async (): Promise<string[]> => {
  const session = driver.session();

  try {
    const result = await session.run(
      `MATCH (s:Style)
       RETURN DISTINCT s.name as styleName
       ORDER BY s.name ASC`
    );

    await session.close();

    return normalizeStyleNames(
      result.records.map((record) => record.get("styleName") as string),
      { strict: false }
    ).sort((a, b) => a.localeCompare(b));
  } catch (error) {
    console.error("Error fetching all styles:", error);
    await session.close();
    return [];
  }
};

export const getStylesWithVideos = async (): Promise<string[]> => {
  const session = driver.session();

  try {
    const result = await session.run(
      `
      MATCH (style:Style)<-[:STYLE]-(v:Video)
      WHERE EXISTS {
        MATCH (v)<-[:IN]-(s:Section)
      }
      RETURN DISTINCT style.name as styleName
      ORDER BY styleName ASC
      `
    );

    const styles = normalizeStyleNames(
      result.records
        .map((record) => record.get("styleName") as string)
        .filter((name): name is string => Boolean(name)),
      { strict: false }
    );

    await session.close();
    return styles.sort((a, b) => a.localeCompare(b));
  } catch (error) {
    console.error("Error fetching styles with videos:", error);
    await session.close();
    return [];
  }
};

// Gets all images including poster and gallery
export const getEventImages = async (eventId: string) => {
  const session = driver.session();
  const result = await session.run(
    `MATCH (e:Event {id: $eventId})
    OPTIONAL MATCH (e)<-[:POSTER_OF]-(poster:Image)
    OPTIONAL MATCH (e)<-[:PHOTO]-(gallery:Image)

    RETURN poster, gallery
    `,
    {
      eventId,
    }
  );
  await session.close();

  const pictures: string[] = [];

  result.records.forEach((record) => {
    if (record.get("poster")?.properties["url"]) {
      pictures.push(record.get("poster").properties["url"]);
    }
    if (record.get("gallery")?.properties["url"]) {
      pictures.push(record.get("gallery").properties["url"]);
    }
  });

  return pictures;
};

export const getAllCities = async (): Promise<City[]> => {
  const session = driver.session();

  try {
    const result = await session.run(
      `MATCH (c:City)
       RETURN DISTINCT c.id as id, c.name as name, c.region as region, 
              c.countryCode as countryCode, c.timezone as timezone,
              c.latitude as latitude, c.longitude as longitude
       ORDER BY c.name ASC`
    );

    await session.close();

    return result.records.map((record) => ({
      id: String(record.get("id")),
      name: record.get("name") as string,
      region: record.get("region") || "",
      countryCode: record.get("countryCode") || "",
      timezone: record.get("timezone") || undefined,
      latitude: record.get("latitude")
        ? Number(record.get("latitude"))
        : undefined,
      longitude: record.get("longitude")
        ? Number(record.get("longitude"))
        : undefined,
    }));
  } catch (error) {
    console.error("Error fetching all cities:", error);
    await session.close();
    return [];
  }
};

/**
 * Get cities that have at least one future event or workshop
 * Filters cities to only include those with events/workshops on or after today
 */
export const getCitiesWithFutureEvents = async (): Promise<City[]> => {
  const session = driver.session();

  try {
    const today = new Date().toISOString().split("T")[0]; // YYYY-MM-DD format

    // Get cities with events that have future startDate or workshops with future dates
    const result = await session.run(
      `MATCH (c:City)
       WHERE EXISTS {
         // Check for events with future startDate
         MATCH (c)<-[:IN]-(e:Event)
         WHERE (e.status = 'visible' OR e.status IS NULL)
           AND e.startDate >= $today
       } OR EXISTS {
         // Check for workshops with future dates
         MATCH (c)<-[:IN]-(w:Workshop)
         WHERE w.startDate >= $today
       }
       RETURN DISTINCT c.id as id, c.name as name, c.region as region, 
              c.countryCode as countryCode, c.timezone as timezone,
              c.latitude as latitude, c.longitude as longitude`,
      { today }
    );

    const citiesFromStartDate = result.records.map((record) => ({
      id: String(record.get("id")),
      name: record.get("name") as string,
      region: record.get("region") || "",
      countryCode: record.get("countryCode") || "",
      timezone: record.get("timezone") || undefined,
      latitude: record.get("latitude")
        ? Number(record.get("latitude"))
        : undefined,
      longitude: record.get("longitude")
        ? Number(record.get("longitude"))
        : undefined,
    }));

    // Also check events with dates arrays that might have future dates
    // (events where startDate might be in the past but dates array has future dates)
    const eventsWithDatesArray = await session.run(
      `MATCH (c:City)<-[:IN]-(e:Event)
       WHERE (e.status = 'visible' OR e.status IS NULL)
         AND e.dates IS NOT NULL
         AND (e.startDate IS NULL OR e.startDate < $today)
       RETURN DISTINCT c.id as cityId, c.name as name, c.region as region,
              c.countryCode as countryCode, c.timezone as timezone,
              c.latitude as latitude, c.longitude as longitude,
              e.dates as dates`,
      { today }
    );

    // Parse dates arrays and check for future dates
    const cityMap = new Map<string, City>();

    // Add cities from startDate query
    citiesFromStartDate.forEach((city) => {
      cityMap.set(city.id, city);
    });

    // Check events with dates arrays for future dates
    eventsWithDatesArray.records.forEach((record) => {
      const cityId = String(record.get("cityId"));
      const dates = record.get("dates");

      if (dates) {
        try {
          const parsedDates =
            typeof dates === "string" ? JSON.parse(dates) : dates;
          if (Array.isArray(parsedDates)) {
            const hasFutureDate = parsedDates.some((dateObj: any) => {
              if (dateObj && dateObj.date) {
                const eventDate = new Date(dateObj.date);
                const todayDate = new Date(today);
                // Set time to start of day for comparison
                todayDate.setHours(0, 0, 0, 0);
                eventDate.setHours(0, 0, 0, 0);
                return eventDate >= todayDate;
              }
              return false;
            });

            if (hasFutureDate && !cityMap.has(cityId)) {
              // Add city if it has future dates and isn't already in the map
              cityMap.set(cityId, {
                id: cityId,
                name: record.get("name") as string,
                region: record.get("region") || "",
                countryCode: record.get("countryCode") || "",
                timezone: record.get("timezone") || undefined,
                latitude: record.get("latitude")
                  ? Number(record.get("latitude"))
                  : undefined,
                longitude: record.get("longitude")
                  ? Number(record.get("longitude"))
                  : undefined,
              });
            }
          }
        } catch (error) {
          // If parsing fails, skip this event
          console.error("Error parsing dates array:", error);
        }
      }
    });

    await session.close();

    // Convert map to array and sort by name
    return Array.from(cityMap.values()).sort((a, b) =>
      a.name.localeCompare(b.name)
    );
  } catch (error) {
    console.error("Error fetching cities with future events:", error);
    await session.close();
    return [];
  }
};

export const getCitiesWithEvents = async (): Promise<string[]> => {
  const { cities } = await getFilterOptionsFromEvents();
  return cities;
};

/**
 * Returns cities and styles from the same event set: events that have sections
 * with videos (visible). Styles are only those attached to videos in those events.
 */
export const getFilterOptionsFromEvents = async (): Promise<{
  cities: string[];
  styles: string[];
}> => {
  const session = driver.session();

  try {
    const result = await session.run(
      `
      MATCH (c:City)<-[:IN]-(e:Event)
      WHERE (e.status = 'visible' OR e.status IS NULL)
        AND EXISTS {
          MATCH (e)<-[:IN]-(s:Section)
          WHERE EXISTS { (s)<-[:IN]-(v:Video) }
             OR EXISTS { (s)<-[:IN]-(b:Bracket)<-[:IN]-(v:Video) }
        }
      MATCH (e)<-[:IN]-(sec:Section)
      OPTIONAL MATCH (sec)<-[:IN]-(vid:Video)-[:STYLE]->(st:Style)
      OPTIONAL MATCH (sec)<-[:IN]-(b:Bracket)<-[:IN]-(vid2:Video)-[:STYLE]->(st2:Style)
      WITH DISTINCT c.name AS cityName, st.name AS style1, st2.name AS style2
      UNWIND [style1, style2] AS styleName
      RETURN DISTINCT cityName, styleName
      `
    );

    const citySet = new Set<string>();
    const rawStyles: string[] = [];
    for (const record of result.records) {
      const cityName = record.get("cityName");
      const styleName = record.get("styleName");
      if (typeof cityName === "string" && cityName) citySet.add(cityName);
      if (typeof styleName === "string" && styleName) rawStyles.push(styleName);
    }

    await session.close();
    return {
      cities: Array.from(citySet).sort(),
      styles: normalizeStyleNames(rawStyles, { strict: false }).sort((a, b) =>
        a.localeCompare(b)
      ),
    };
  } catch (error) {
    console.error("Error fetching filter options from events:", error);
    await session.close();
    return { cities: [], styles: [] };
  }
};

export const getCityData = async (cityId: string): Promise<CityData | null> => {
  const session = driver.session();

  try {
    // Check if city exists - use stored coordinates from Neo4j (no API calls)
    const cityCheckResult = await session.run(
      `MATCH (c:City {id: $cityId})
       RETURN c.id as id, c.name as name, c.region as region,
              c.countryCode as countryCode, c.timezone as timezone,
              c.latitude as latitude, c.longitude as longitude`,
      { cityId }
    );

    if (cityCheckResult.records.length === 0) {
      return null;
    }

    const cityRecord = cityCheckResult.records[0];

    const city: City = {
      id: String(cityRecord.get("id")),
      name: cityRecord.get("name") as string,
      region: cityRecord.get("region") || "",
      countryCode: cityRecord.get("countryCode") || "",
      timezone: cityRecord.get("timezone") || undefined,
      latitude: cityRecord.get("latitude")
        ? Number(cityRecord.get("latitude"))
        : undefined,
      longitude: cityRecord.get("longitude")
        ? Number(cityRecord.get("longitude"))
        : undefined,
    };

    // Get events in this city
    const eventsResult = await session.run(
      `MATCH (c:City {id: $cityId})<-[:IN]-(e:Event)
       WHERE (e.status = 'visible' OR e.status IS NULL)
       OPTIONAL MATCH (poster:Image)-[:POSTER_OF]->(e)
       WITH e, poster,
            [label IN labels(e) WHERE label IN ['BattleEvent', 'CompetitionEvent', 'ClassEvent', 'WorkshopEvent', 'SessionEvent', 'PartyEvent', 'FestivalEvent', 'PerformanceEvent']] as eventTypeLabels
       RETURN e.id as eventId, e.title as title, e.series as series, e.startDate as date,
              poster.url as imageUrl,
              CASE 
                WHEN size(eventTypeLabels) > 0 THEN 
                  CASE eventTypeLabels[0]
                    WHEN 'BattleEvent' THEN 'Battle'
                    WHEN 'CompetitionEvent' THEN 'Competition'
                    WHEN 'ClassEvent' THEN 'Class'
                    WHEN 'WorkshopEvent' THEN 'Workshop'
                    WHEN 'SessionEvent' THEN 'Session'
                    WHEN 'PartyEvent' THEN 'Party'
                    WHEN 'FestivalEvent' THEN 'Festival'
                    WHEN 'PerformanceEvent' THEN 'Performance'
                    ELSE null
                  END
                ELSE null 
              END as eventType
       ORDER BY e.startDate DESC`,
      { cityId }
    );

    // Get all styles for each event
    const eventStylesResult = await session.run(
      `MATCH (c:City {id: $cityId})<-[:IN]-(e:Event)
       OPTIONAL MATCH (e)<-[:IN]-(s:Section)-[:STYLE]->(sectionStyle:Style)
       OPTIONAL MATCH (e)<-[:IN]-(s2:Section)<-[:IN]-(v:Video)-[:STYLE]->(videoStyle:Style)
       OPTIONAL MATCH (e)<-[:IN]-(s3:Section)<-[:IN]-(b:Bracket)<-[:IN]-(bv:Video)-[:STYLE]->(bracketVideoStyle:Style)
       WITH e.id as eventId,
            collect(DISTINCT sectionStyle.name) as sectionStyles,
            collect(DISTINCT videoStyle.name) as videoStyles,
            collect(DISTINCT bracketVideoStyle.name) as bracketVideoStyles
       WITH eventId,
            [style IN sectionStyles WHERE style IS NOT NULL] as filteredSectionStyles,
            [style IN videoStyles WHERE style IS NOT NULL] as filteredVideoStyles,
            [style IN bracketVideoStyles WHERE style IS NOT NULL] as filteredBracketVideoStyles
       RETURN eventId,
              filteredSectionStyles + filteredVideoStyles + filteredBracketVideoStyles as allStyles`,
      { cityId }
    );

    // Create styles map for events
    const eventStylesMap = new Map<string, string[]>();
    eventStylesResult.records.forEach((record) => {
      const eventId = record.get("eventId");
      const allStyles = (record.get("allStyles") || []) as unknown[];
      const uniqueStyles = normalizeStyleNames(
        allStyles.filter(
          (s): s is string => typeof s === "string" && s !== null
        ),
        { strict: false }
      );
      eventStylesMap.set(eventId, uniqueStyles);
    });

    // Build events array
    const events: TEventCard[] = eventsResult.records.map((record) => {
      const eventId = record.get("eventId");
      return {
        id: eventId,
        title: record.get("title"),
        series: record.get("series") ?? undefined,
        imageUrl: record.get("imageUrl"),
        date: record.get("date"),
        city: city.name,
        styles: eventStylesMap.get(eventId) || [],
        eventType: record.get("eventType") as EventType | undefined,
      };
    });

    // Get users in this city
    const usersResult = await session.run(
      `MATCH (u:User)-[:LOCATED_IN]->(c:City {id: $cityId})
       OPTIONAL MATCH (u)-[:STYLE]->(s:Style)
       RETURN u.id as id, u.displayName as displayName, u.username as username,
              u.image as image, collect(DISTINCT s.name) as styles
       ORDER BY u.displayName ASC, u.username ASC`,
      { cityId }
    );

    const users = usersResult.records.map((record) => ({
      id: record.get("id"),
      displayName: record.get("displayName") || "",
      username: record.get("username") || "",
      image: record.get("image"),
      styles: normalizeStyleNames(
        (record.get("styles") || []).filter(
          (s: unknown): s is string =>
            s !== null && s !== undefined && typeof s === "string"
        ) as string[],
        { strict: false }
      ),
    }));

    await session.close();

    return {
      city,
      events,
      users,
    };
  } catch (error) {
    console.error("Error fetching city data:", error);
    await session.close();
    return null;
  }
};

export const getCitySchedule = async (
  cityId: string,
  startDate?: string,
  endDate?: string
): Promise<CityScheduleData | null> => {
  const session = driver.session();

  try {
    // Build date filter conditions
    let dateFilter = "";
    const params: { cityId: string; startDate?: string; endDate?: string } = {
      cityId,
    };

    if (startDate) {
      params.startDate = startDate;
      dateFilter += " AND (e.startDate >= $startDate OR e.dates IS NOT NULL)";
    }

    if (endDate) {
      params.endDate = endDate;
      dateFilter += " AND (e.startDate <= $endDate OR e.dates IS NOT NULL)";
    }

    // Get events in this city with full details
    const eventsResult = await session.run(
      `MATCH (c:City {id: $cityId})<-[:IN]-(e:Event)
       WHERE (e.status = 'visible' OR e.status IS NULL)${dateFilter}
       OPTIONAL MATCH (poster:Image)-[:POSTER_OF]->(e)
       WITH e, poster, c,
            [label IN labels(e) WHERE label IN ['BattleEvent', 'CompetitionEvent', 'ClassEvent', 'WorkshopEvent', 'SessionEvent', 'PartyEvent', 'FestivalEvent', 'PerformanceEvent']][0] as eventTypeLabel
       RETURN e.id as id, e.title as title, e.startDate as startDate,
              e.startTime as startTime, e.endTime as endTime, e.dates as dates,
              e.location as location, c.name as cityName,
              c.region as cityRegion, c.countryCode as cityCountryCode,
              eventTypeLabel,
              CASE WHEN poster IS NOT NULL THEN {
                id: poster.id,
                title: poster.title,
                url: poster.url,
                type: poster.type
              } ELSE null END as poster`,
      params
    );

    // Get event styles (including event-level styles)
    const eventStylesResult = await session.run(
      `MATCH (c:City {id: $cityId})<-[:IN]-(e:Event)
       WHERE (e.status = 'visible' OR e.status IS NULL)${dateFilter}
       OPTIONAL MATCH (e)-[:STYLE]->(eventStyle:Style)
       OPTIONAL MATCH (e)<-[:IN]-(s:Section)-[:STYLE]->(sectionStyle:Style)
       OPTIONAL MATCH (e)<-[:IN]-(s2:Section)<-[:IN]-(v:Video)-[:STYLE]->(videoStyle:Style)
       OPTIONAL MATCH (e)<-[:IN]-(s3:Section)<-[:IN]-(b:Bracket)<-[:IN]-(bv:Video)-[:STYLE]->(bracketVideoStyle:Style)
       WITH e.id as eventId,
            collect(DISTINCT eventStyle.name) as eventStyles,
            collect(DISTINCT sectionStyle.name) as sectionStyles,
            collect(DISTINCT videoStyle.name) as videoStyles,
            collect(DISTINCT bracketVideoStyle.name) as bracketVideoStyles
       WITH eventId,
            [style IN eventStyles WHERE style IS NOT NULL] as filteredEventStyles,
            [style IN sectionStyles WHERE style IS NOT NULL] as filteredSectionStyles,
            [style IN videoStyles WHERE style IS NOT NULL] as filteredVideoStyles,
            [style IN bracketVideoStyles WHERE style IS NOT NULL] as filteredBracketVideoStyles
       RETURN eventId,
              filteredEventStyles + filteredSectionStyles + filteredVideoStyles + filteredBracketVideoStyles as allStyles`,
      params
    );

    // Create styles map for events
    const eventStylesMap = new Map<string, string[]>();
    eventStylesResult.records.forEach((record) => {
      const eventId = record.get("eventId");
      const allStyles = (record.get("allStyles") || []) as unknown[];
      const uniqueStyles = normalizeStyleNames(
        allStyles.filter(
          (s): s is string => typeof s === "string" && s !== null
        ),
        { strict: false }
      );
      eventStylesMap.set(eventId, uniqueStyles);
    });

    // Build events array and filter by date range if provided
    const start = startDate ? new Date(startDate) : null;
    const end = endDate ? new Date(endDate) : null;

    const events: CalendarEventData[] = eventsResult.records
      .map((record) => {
        const eventId = record.get("id");
        const dates = record.get("dates");
        const eventTypeLabel = record.get("eventTypeLabel");
        let parsedDates: EventDate[] = [];
        if (dates) {
          try {
            parsedDates = typeof dates === "string" ? JSON.parse(dates) : dates;
          } catch {
            parsedDates = [];
          }
        }
        return {
          id: eventId,
          title: record.get("title"),
          startDate: record.get("startDate"), // Keep for backward compatibility
          startTime: record.get("startTime") || undefined,
          endTime: record.get("endTime") || undefined,
          dates: Array.isArray(parsedDates) ? parsedDates : undefined,
          eventType: eventTypeLabel
            ? getEventTypeFromLabel(eventTypeLabel) || "Other"
            : "Other",
          location: record.get("location") || undefined,
          cityName: cityLabelFromRecord(record),
          poster: record.get("poster") || null,
          styles: eventStylesMap.get(eventId) || [],
        };
      })
      .filter((event) => {
        // If no date range specified, include all events
        if (!start && !end) return true;

        // Check if event has dates array
        if (event.dates && event.dates.length > 0) {
          // Include if any date in the array falls within the range
          return event.dates.some((dateObj: EventDate) => {
            const eventDate = new Date(dateObj.date);
            if (start && eventDate < start) return false;
            if (end && eventDate > end) return false;
            return true;
          });
        }

        // Check startDate for events without dates array
        if (event.startDate) {
          const eventDate = new Date(event.startDate);
          if (start && eventDate < start) return false;
          if (end && eventDate > end) return false;
          return true;
        }

        // If no date information, exclude from filtered results
        return false;
      });

    // Build workshop date filter
    let workshopDateFilter = "";
    if (startDate) {
      workshopDateFilter += " AND w.startDate >= $startDate";
    }
    if (endDate) {
      workshopDateFilter += " AND w.startDate <= $endDate";
    }

    // Get workshops in this city
    const workshopsResult = await session.run(
      `MATCH (c:City {id: $cityId})<-[:IN]-(w:Workshop)
       WHERE 1=1${workshopDateFilter}
       OPTIONAL MATCH (wPoster:Image)-[:POSTER_OF]->(w)
       RETURN w.id as id, w.title as title, w.startDate as startDate,
              w.startTime as startTime, w.endTime as endTime,
              w.location as location, c.name as cityName,
              c.region as cityRegion, c.countryCode as cityCountryCode,
              CASE WHEN wPoster IS NOT NULL THEN {
                id: wPoster.id,
                title: wPoster.title,
                url: wPoster.url,
                type: wPoster.type
              } ELSE null END as poster`,
      params
    );

    // Get workshop styles
    const workshopStylesResult = await session.run(
      `MATCH (c:City {id: $cityId})<-[:IN]-(w:Workshop)
       WHERE 1=1${workshopDateFilter}
       OPTIONAL MATCH (w)-[:STYLE]->(style:Style)
       WITH w.id as workshopId, collect(DISTINCT style.name) as styles
       RETURN workshopId, styles`,
      params
    );

    // Get video styles for workshops
    const workshopVideoStylesResult = await session.run(
      `MATCH (c:City {id: $cityId})<-[:IN]-(w:Workshop)<-[:IN]-(v:Video)-[:STYLE]->(style:Style)
       WHERE 1=1${workshopDateFilter}
       WITH w.id as workshopId, collect(DISTINCT style.name) as styles
       RETURN workshopId, styles`,
      params
    );

    // Create styles maps for workshops
    const workshopStylesMap = new Map<string, string[]>();
    workshopStylesResult.records.forEach((record) => {
      workshopStylesMap.set(
        record.get("workshopId"),
        normalizeStyleNames((record.get("styles") || []) as string[], {
          strict: false,
        })
      );
    });

    const workshopVideoStylesMap = new Map<string, string[]>();
    workshopVideoStylesResult.records.forEach((record) => {
      workshopVideoStylesMap.set(
        record.get("workshopId"),
        normalizeStyleNames((record.get("styles") || []) as string[], {
          strict: false,
        })
      );
    });

    // Convert workshops to CalendarEventData format and filter by date range
    const workshopEvents: CalendarEventData[] = workshopsResult.records
      .map((record) => {
        const workshopId = record.get("id");
        const workshopStyles = workshopStylesMap.get(workshopId) || [];
        const videoStyles = workshopVideoStylesMap.get(workshopId) || [];
        const allStyles = normalizeStyleNames(
          [...workshopStyles, ...videoStyles],
          { strict: false }
        );

        return {
          id: workshopId,
          title: record.get("title"),
          startDate: record.get("startDate"),
          startTime: record.get("startTime") || undefined,
          endTime: record.get("endTime") || undefined,
          dates: undefined, // Workshops use single date
          eventType: "Workshop" as EventType,
          location: record.get("location") || undefined,
          cityName: cityLabelFromRecord(record),
          poster: record.get("poster") || null,
          styles: allStyles,
        };
      })
      .filter((workshop) => {
        // If no date range specified, include all workshops
        if (!start && !end) return true;

        // Filter by startDate
        if (workshop.startDate) {
          const workshopDate = new Date(workshop.startDate);
          if (start && workshopDate < start) return false;
          if (end && workshopDate > end) return false;
          return true;
        }

        return false;
      });

    // Build workshops array for backward compatibility
    const workshops: CalendarWorkshopData[] = workshopsResult.records.map(
      (record) => {
        const workshopId = record.get("id");
        const workshopStyles = workshopStylesMap.get(workshopId) || [];
        const videoStyles = workshopVideoStylesMap.get(workshopId) || [];
        const allStyles = normalizeStyleNames(
          [...workshopStyles, ...videoStyles],
          { strict: false }
        );

        return {
          id: workshopId,
          title: record.get("title"),
          startDate: record.get("startDate"),
          startTime: record.get("startTime") || undefined,
          endTime: record.get("endTime") || undefined,
          poster: record.get("poster") || null,
          styles: allStyles,
        };
      }
    );

    // Get sessions in this city (sessions use dates array, so we filter in code)
    const sessionsResult = await session.run(
      `MATCH (c:City {id: $cityId})<-[:IN]-(s:Session)
       OPTIONAL MATCH (sPoster:Image)-[:POSTER_OF]->(s)
       RETURN s.id as id, s.title as title, s.dates as dates,
              c.name as cityName,
              c.region as cityRegion, c.countryCode as cityCountryCode,
              CASE WHEN sPoster IS NOT NULL THEN {
                id: sPoster.id,
                title: sPoster.title,
                url: sPoster.url,
                type: sPoster.type
              } ELSE null END as poster`,
      { cityId }
    );

    // Get session styles
    const sessionStylesResult = await session.run(
      `MATCH (c:City {id: $cityId})<-[:IN]-(s:Session)
       OPTIONAL MATCH (s)-[:STYLE]->(style:Style)
       WITH s.id as sessionId, collect(DISTINCT style.name) as styles
       RETURN sessionId, styles`,
      { cityId }
    );

    // Get video styles for sessions
    const sessionVideoStylesResult = await session.run(
      `MATCH (c:City {id: $cityId})<-[:IN]-(s:Session)<-[:IN]-(v:Video)-[:STYLE]->(style:Style)
       WITH s.id as sessionId, collect(DISTINCT style.name) as styles
       RETURN sessionId, styles`,
      { cityId }
    );

    // Create styles maps for sessions
    const sessionStylesMap = new Map<string, string[]>();
    sessionStylesResult.records.forEach((record) => {
      sessionStylesMap.set(
        record.get("sessionId"),
        normalizeStyleNames((record.get("styles") || []) as string[], {
          strict: false,
        })
      );
    });

    const sessionVideoStylesMap = new Map<string, string[]>();
    sessionVideoStylesResult.records.forEach((record) => {
      sessionVideoStylesMap.set(
        record.get("sessionId"),
        normalizeStyleNames((record.get("styles") || []) as string[], {
          strict: false,
        })
      );
    });

    // Convert sessions to CalendarEventData format and add to events array
    const sessionEvents: CalendarEventData[] = sessionsResult.records.map(
      (record) => {
        const sessionId = record.get("id");
        const sessionStyles = sessionStylesMap.get(sessionId) || [];
        const videoStyles = sessionVideoStylesMap.get(sessionId) || [];
        const allStyles = normalizeStyleNames([...sessionStyles, ...videoStyles], {
          strict: false,
        });

        const datesStr = record.get("dates") || "[]";
        let parsedDates: EventDate[] = [];
        try {
          parsedDates =
            typeof datesStr === "string" ? JSON.parse(datesStr) : datesStr;
        } catch {
          parsedDates = [];
        }

        return {
          id: sessionId,
          title: record.get("title"),
          startDate: parsedDates.length > 0 ? parsedDates[0].date : undefined,
          startTime:
            parsedDates.length > 0 ? parsedDates[0].startTime : undefined,
          endTime: parsedDates.length > 0 ? parsedDates[0].endTime : undefined,
          dates:
            Array.isArray(parsedDates) && parsedDates.length > 0
              ? parsedDates
              : undefined,
          eventType: "Session" as EventType,
          location: record.get("location") || undefined,
          cityName: cityLabelFromRecord(record),
          poster: record.get("poster") || null,
          styles: allStyles,
        };
      }
    );

    // Build sessions array for backward compatibility
    const sessions: CalendarSessionData[] = sessionsResult.records.map(
      (record) => {
        const sessionId = record.get("id");
        const sessionStyles = sessionStylesMap.get(sessionId) || [];
        const videoStyles = sessionVideoStylesMap.get(sessionId) || [];
        const allStyles = normalizeStyleNames([...sessionStyles, ...videoStyles], {
          strict: false,
        });

        return {
          id: sessionId,
          title: record.get("title"),
          dates: record.get("dates") || "[]", // JSON string
          poster: record.get("poster") || null,
          styles: allStyles,
        };
      }
    );

    await session.close();

    // Filter sessions by date range if provided (sessions use dates array)
    let filteredSessionEvents = sessionEvents;
    let filteredSessions = sessions;

    if (startDate || endDate) {
      const start = startDate ? new Date(startDate) : null;
      const end = endDate ? new Date(endDate) : null;

      filteredSessionEvents = sessionEvents.filter((session) => {
        if (!session.dates || session.dates.length === 0) {
          return false;
        }
        return session.dates.some((dateObj: EventDate) => {
          const eventDate = new Date(dateObj.date);
          if (start && eventDate < start) return false;
          if (end && eventDate > end) return false;
          return true;
        });
      });

      filteredSessions = sessions.filter((session) => {
        let parsedDates: EventDate[] = [];
        try {
          const datesStr = session.dates || "[]";
          parsedDates =
            typeof datesStr === "string" ? JSON.parse(datesStr) : datesStr;
        } catch {
          return false;
        }
        return parsedDates.some((dateObj: EventDate) => {
          const eventDate = new Date(dateObj.date);
          if (start && eventDate < start) return false;
          if (end && eventDate > end) return false;
          return true;
        });
      });
    }

    // Merge all events into a single array
    const allEvents = [...events, ...workshopEvents, ...filteredSessionEvents];

    return {
      events: allEvents, // All events including workshops and sessions
      workshops, // Kept for backward compatibility
      sessions: filteredSessions, // Kept for backward compatibility
    };
  } catch (error) {
    console.error("Error fetching city schedule:", error);
    await session.close();
    return null;
  }
};

/**
 * Get calendar events for a city by slug, optionally filtered by style, event type, and date range
 * @param citySlug - The city slug (e.g., "vancouver-bc-ca")
 * @param style - Optional style name to filter events
 * @param startDate - Optional start date for filtering events (ISO string)
 * @param endDate - Optional end date for filtering events (ISO string)
 * @param cities - Optional array of cities to reuse instead of fetching (avoids redundant getAllCities call)
 * @param eventType - Optional event type to filter events (e.g., "Battle", "Workshop")
 * @returns Array of CalendarEventData
 */
export const getCalendarEvents = async (
  citySlug: string,
  style?: string,
  startDate?: string,
  endDate?: string,
  cities?: City[],
  eventType?: string
): Promise<CalendarEventData[]> => {
  // Use provided cities or fetch if not provided
  const citiesList = cities || (await getAllCities());
  const city = citiesList.find((c) => {
    const computedSlug = generateCitySlug(c);
    return computedSlug === citySlug;
  });

  if (!city) {
    return [];
  }

  // Get city schedule with date range
  const schedule = await getCitySchedule(city.id, startDate, endDate);

  if (!schedule) {
    return [];
  }

  let events = schedule.events;

  // Filter by style if provided
  if (style) {
    const normalizedStyle = resolveCanonicalStyleName(style);
    if (!normalizedStyle) {
      return [];
    }
    events = events.filter((event) => {
      const eventStyles = event.styles || [];
      return eventStyles.some(
        (eventStyle) =>
          resolveCanonicalStyleName(eventStyle) === normalizedStyle
      );
    });
  }

  // Filter by event type if provided
  if (eventType) {
    events = events.filter(
      (event) =>
        event.eventType?.toLowerCase() === eventType.toLowerCase()
    );
  }

  return events;
};

/**
 * Get calendar events across all cities for a single country.
 * Intended for "All cities in country" calendar view.
 */
export const getCalendarEventsForCountry = async (
  countryCode: string,
  style?: string,
  startDate?: string,
  endDate?: string,
  cities?: City[],
  eventType?: string
): Promise<CalendarEventData[]> => {
  const normalizedCountryCode = countryCode.trim().toUpperCase();
  if (!normalizedCountryCode) {
    return [];
  }

  const citiesList = cities || (await getAllCities());
  const countryCities = citiesList.filter(
    (city) => city.countryCode?.toUpperCase() === normalizedCountryCode
  );

  if (countryCities.length === 0) {
    return [];
  }

  const schedules = await Promise.all(
    countryCities.map((city) => getCitySchedule(city.id, startDate, endDate))
  );

  let events = schedules.flatMap((schedule) => schedule?.events || []);

  // Filter by style if provided
  if (style) {
    const normalizedStyle = resolveCanonicalStyleName(style);
    if (!normalizedStyle) {
      return [];
    }
    events = events.filter((event) => {
      const eventStyles = event.styles || [];
      return eventStyles.some(
        (eventStyle) =>
          resolveCanonicalStyleName(eventStyle) === normalizedStyle
      );
    });
  }

  // Filter by event type if provided
  if (eventType) {
    events = events.filter(
      (event) => event.eventType?.toLowerCase() === eventType.toLowerCase()
    );
  }

  // Defensive dedupe in case an event is linked multiple times.
  const seen = new Set<string>();
  return events.filter((event) => {
    if (!event.id || seen.has(event.id)) {
      return false;
    }
    seen.add(event.id);
    return true;
  });
};

export const searchEvents = async (
  keyword?: string
): Promise<Array<{ id: string; title: string }>> => {
  const session = driver.session();

  try {
    let query = `MATCH (e:Event)
                 WHERE (e.status = 'visible' OR e.status IS NULL)`;
    const params: SearchParams = {};

    if (keyword && keyword.trim()) {
      query += ` AND toLower(e.title) CONTAINS toLower($keyword)`;
      params.keyword = keyword.trim();
    }

    query += ` RETURN e.id as id, e.title as title ORDER BY e.title LIMIT 20`;

    const result = await session.run(query, params);

    return result.records.map((record) => ({
      id: record.get("id"),
      title: record.get("title"),
    }));
  } finally {
    await session.close();
  }
};

/**
 * Search events that a user has access to (created, team member, moderator, admin, super_admin)
 */

export const searchAccessibleEvents = async (
  userId: string,
  authLevel: number,
  keyword?: string
): Promise<Array<{ id: string; title: string }>> => {
  const session = driver.session();

  try {
    let query = ``;
    const params: SearchParams & { userId: string } = { userId };

    // If user is moderator, admin, or super_admin, they can see all events
    if (authLevel >= AUTH_LEVELS.MODERATOR) {
      query = `MATCH (e:Event)`;

      if (keyword && keyword.trim()) {
        query += ` WHERE toLower(e.title) CONTAINS toLower($keyword)`;
        params.keyword = keyword.trim();
      }
    } else {
      // Otherwise, only show events where user is creator or team member
      query = `
        MATCH (u:User {id: $userId})
        OPTIONAL MATCH (u)-[:CREATED]->(e1:Event)
        OPTIONAL MATCH (u)-[:TEAM_MEMBER]->(e2:Event)
        WITH collect(DISTINCT e1) + collect(DISTINCT e2) as events
        UNWIND events as e
        WHERE e IS NOT NULL
      `;

      if (keyword && keyword.trim()) {
        query += ` AND toLower(e.title) CONTAINS toLower($keyword)`;
        params.keyword = keyword.trim();
      }
    }

    query += ` RETURN DISTINCT e.id as id, e.title as title ORDER BY e.title LIMIT 20`;

    const result = await session.run(query, params);

    return result.records.map((record) => ({
      id: record.get("id"),
      title: record.get("title"),
    }));
  } finally {
    await session.close();
  }
};

export async function getLatestBattleSections(): Promise<
  Array<{
    section: Section;
    eventId: string;
    eventTitle: string;
    city?: string;
  }>
> {
  const session = driver.session();

  try {
    // Get latest events that have battle sections with videos, with one battle section per event
    const eventsResult = await session.run(
      `
      MATCH (e:Event)
      WHERE (e.status = 'visible' OR e.status IS NULL)
      MATCH (e)<-[:IN]-(s:BattleSection)
      OPTIONAL MATCH (e)-[:IN]->(c:City)
      WHERE EXISTS {
        MATCH (s)<-[:IN]-(v:Video)
      } OR EXISTS {
        MATCH (s)<-[:IN]-(b:Bracket)<-[:IN]-(v:Video)
      }
      WITH e, s, c
      ORDER BY e.updatedAt DESC, e.createdAt DESC, COALESCE(s.position, 999999) ASC
      WITH e, collect(s)[0] as firstSection, c
      RETURN e.id as eventId, e.title as eventTitle, firstSection.id as sectionId, firstSection.title as sectionTitle, c.name as cityName
      LIMIT 6
      `
    );

    const result: Array<{
      section: Section;
      eventId: string;
      eventTitle: string;
      city?: string;
    }> = [];

    for (const record of eventsResult.records) {
      const eventId = record.get("eventId");
      const eventTitle = record.get("eventTitle");
      const sectionId = record.get("sectionId");
      const sectionTitle = record.get("sectionTitle");
      const cityName = record.get("cityName") as string | null;

      // Get section details with video and bracket counts
      const sectionResult = await session.run(
        `
        MATCH (s:Section {id: $sectionId})
        OPTIONAL MATCH (s)<-[:IN]-(v:Video)
        WHERE NOT EXISTS {
          MATCH (s)<-[:IN]-(b:Bracket)<-[:IN]-(v)
        }
        WITH s, v
        ORDER BY COALESCE(v.position, 999999) ASC
        WITH s, collect(DISTINCT v) as directVideos
        OPTIONAL MATCH (s)<-[:IN]-(b:Bracket)
        WITH s, directVideos, b
        ORDER BY COALESCE(b.position, 999999) ASC
        WITH s, directVideos, collect(DISTINCT b) as brackets
        OPTIONAL MATCH (b)<-[:IN]-(v2:Video)
        WITH s, directVideos, brackets, v2
        ORDER BY COALESCE(v2.position, 999999) ASC
        WITH s, directVideos, brackets, collect(DISTINCT v2) as bracketVideos
        RETURN s.id as id, s.title as title, s.description as description,
               s.applyStylesToVideos as applyStylesToVideos,
               size(directVideos) as directVideoCount,
               size(brackets) as bracketCount,
               size(bracketVideos) as bracketVideoCount
        `,
        { sectionId }
      );

      if (sectionResult.records.length === 0) continue;

      const sectionRecord = sectionResult.records[0];
      // Convert BigInt values from Neo4j to numbers
      const directVideoCount = Number(sectionRecord.get("directVideoCount"));
      const bracketCount = Number(sectionRecord.get("bracketCount"));
      const bracketVideoCount = Number(sectionRecord.get("bracketVideoCount"));
      const hasBrackets = bracketCount > 0;

      // Get section styles
      const stylesResult = await session.run(
        `
        MATCH (s:Section {id: $sectionId})-[:STYLE]->(style:Style)
        RETURN collect(style.name) as styles
        `,
        { sectionId }
      );

      const styles =
        stylesResult.records.length > 0
          ? (stylesResult.records[0].get("styles") as string[])
          : [];

      // Create minimal video/bracket objects for counting
      // The section card calculates counts from array lengths
      const videos: Video[] = Array(directVideoCount)
        .fill(null)
        .map((_, i) => ({
          id: `temp-${sectionId}-video-${i}`,
          title: "",
          src: "",
          type: "battle" as const,
        }));

      // Distribute bracket videos across brackets for accurate counting
      const brackets: Bracket[] = hasBrackets
        ? Array(bracketCount)
            .fill(null)
            .map((_, i) => {
              // Distribute videos evenly, with remainder going to first brackets
              const videosPerBracket = Math.floor(
                bracketVideoCount / bracketCount
              );
              const remainder = bracketVideoCount % bracketCount;
              const videoCount = videosPerBracket + (i < remainder ? 1 : 0);
              return {
                id: `temp-${sectionId}-bracket-${i}`,
                title: "",
                videos: Array(videoCount)
                  .fill(null)
                  .map((_, j) => ({
                    id: `temp-${sectionId}-bracket-${i}-video-${j}`,
                    title: "",
                    src: "",
                    type: "battle" as const,
                  })),
              };
            })
        : [];

      // Build section object
      const section: Section = {
        id: sectionId,
        title: sectionTitle,
        description: sectionRecord.get("description") as string | undefined,
        sectionType: "Battle",
        hasBrackets,
        videos,
        brackets,
        styles: styles.length > 0 ? styles : undefined,
        // Set applyStylesToVideos to true to ensure section styles are displayed
        // (since temporary videos don't have their own styles)
        applyStylesToVideos: true,
      };

      result.push({
        section,
        eventId,
        eventTitle,
        city: cityName || undefined,
      });
    }

    return result;
  } finally {
    await session.close();
  }
}

/**
 * Get events that have sections with videos, ordered by most recently added
 * Used for "Watch Past Events" section on homepage
 */
export async function getEventsWithVideosForWatch(
  limit: number = 6
): Promise<TEventCard[]> {
  const session = driver.session();

  try {
    // Get events that have sections with videos, ordered by most recently updated
    const eventsResult = await session.run(
      `
      MATCH (e:Event)
      WHERE (e.status = 'visible' OR e.status IS NULL)
      MATCH (e)<-[:IN]-(s:Section)
      WHERE EXISTS {
        MATCH (s)<-[:IN]-(v:Video)
      } OR EXISTS {
        MATCH (s)<-[:IN]-(b:Bracket)<-[:IN]-(v:Video)
      }
      OPTIONAL MATCH (e)-[:IN]->(c:City)
      OPTIONAL MATCH (poster:Image)-[:POSTER_OF]->(e)
      WITH DISTINCT e, c, poster,
           [label IN labels(e) WHERE label IN ['BattleEvent', 'CompetitionEvent', 'ClassEvent', 'WorkshopEvent', 'SessionEvent', 'PartyEvent', 'FestivalEvent', 'PerformanceEvent']] as eventTypeLabels
      ORDER BY e.updatedAt DESC, e.createdAt DESC
      LIMIT $limit
      RETURN e.id as eventId, 
             e.title as eventTitle, 
             e.dates as eventDates,
             e.startDate as eventStartDate,
             c.name as cityName,
             c.id as cityId,
             poster.url as posterUrl,
             CASE 
               WHEN size(eventTypeLabels) > 0 THEN 
                 CASE eventTypeLabels[0]
                   WHEN 'BattleEvent' THEN 'Battle'
                   WHEN 'CompetitionEvent' THEN 'Competition'
                   WHEN 'ClassEvent' THEN 'Class'
                   WHEN 'WorkshopEvent' THEN 'Workshop'
                   WHEN 'SessionEvent' THEN 'Session'
                   WHEN 'PartyEvent' THEN 'Party'
                   WHEN 'FestivalEvent' THEN 'Festival'
                   WHEN 'PerformanceEvent' THEN 'Performance'
                   ELSE null
                 END
               ELSE null 
             END as eventType
      `,
      { limit: int(limit) }
    );

    const eventIds = eventsResult.records.map(
      (r) => r.get("eventId") as string
    );

    if (eventIds.length === 0) {
      return [];
    }

    // Get styles for each event
    const stylesResult = await session.run(
      `
      UNWIND $eventIds as eventId
      MATCH (e:Event {id: eventId})
      OPTIONAL MATCH (e)-[:STYLE]->(style:Style)
      OPTIONAL MATCH (e)<-[:IN]-(s:Section)-[:STYLE]->(sectionStyle:Style)
      WITH eventId, collect(DISTINCT style.name) + collect(DISTINCT sectionStyle.name) as allStyles
      RETURN eventId, allStyles
      `,
      { eventIds }
    );

    const stylesMap = new Map<string, string[]>();
    for (const record of stylesResult.records) {
      const eventId = record.get("eventId") as string;
      const styles = normalizeStyleNames(
        ((record.get("allStyles") as string[] | null) || []).filter(
          (s) => s !== null
        ),
        { strict: false }
      );
      stylesMap.set(eventId, styles);
    }

    // Helper function to format date for display (MM/DD/YY format)
    const formatDisplayDate = (
      dates: string | null | undefined,
      startDate: string | null | undefined
    ): string => {
      if (dates) {
        try {
          const parsedDates: EventDate[] =
            typeof dates === "string" ? JSON.parse(dates) : dates;
          if (Array.isArray(parsedDates) && parsedDates.length > 0) {
            const firstDate = parsedDates[0];
            if (firstDate.date) {
              // If already in MM/DD/YYYY format, convert to MM/DD/YY
              if (firstDate.date.includes("/")) {
                const parts = firstDate.date.split("/");
                if (parts.length === 3) {
                  const year = parts[2].slice(-2);
                  return `${parts[0]}/${parts[1]}/${year}`;
                }
              }
              // Try to parse and format
              try {
                const dateObj = new Date(firstDate.date);
                if (!isNaN(dateObj.getTime())) {
                  const month = String(dateObj.getMonth() + 1).padStart(2, "0");
                  const day = String(dateObj.getDate()).padStart(2, "0");
                  const year = String(dateObj.getFullYear()).slice(-2);
                  return `${month}/${day}/${year}`;
                }
              } catch {
                // Fallback
              }
            }
          }
        } catch {
          // Fallback to startDate
        }
      }

      if (startDate) {
        try {
          const dateObj = new Date(startDate);
          if (!isNaN(dateObj.getTime())) {
            const month = String(dateObj.getMonth() + 1).padStart(2, "0");
            const day = String(dateObj.getDate()).padStart(2, "0");
            const year = String(dateObj.getFullYear()).slice(-2);
            return `${month}/${day}/${year}`;
          }
        } catch {
          // Fallback
        }
      }

      return "";
    };

    // Helper function to count additional dates
    const countAdditionalDates = (dates: string | null | undefined): number => {
      if (!dates) return 0;
      try {
        const parsedDates: EventDate[] =
          typeof dates === "string" ? JSON.parse(dates) : dates;
        if (Array.isArray(parsedDates) && parsedDates.length > 1) {
          return parsedDates.length - 1;
        }
      } catch {
        // Fallback
      }
      return 0;
    };

    // Thumbnails live on the Postgres read model, resolved at publish time —
    // see lib/utils/event-thumbnail.ts. Reading them back here rather than
    // re-walking the graph keeps one ladder rather than two.
    const cardRows = await prisma.eventCard.findMany({
      where: { eventId: { in: eventIds } },
      select: {
        eventId: true,
        series: true,
        datePrecision: true,
        thumbnailVideoSrc: true,
        thumbnailTier: true,
        videoCount: true,
        sectionCount: true,
      },
    });
    const cardById = new Map(cardRows.map((row) => [row.eventId, row]));

    // Build TEventCard array
    const result: TEventCard[] = eventsResult.records.map((record) => {
      const eventId = record.get("eventId") as string;
      const eventTitle = record.get("eventTitle") as string;
      const eventDates = record.get("eventDates") as string | null;
      const eventStartDate = record.get("eventStartDate") as string | null;
      const cityName = record.get("cityName") as string | null;
      const cityId = record.get("cityId") as string | null;
      const posterUrl = record.get("posterUrl") as string | null;
      const eventType = record.get("eventType") as EventType | null;

      const styles = stylesMap.get(eventId) || [];
      const displayDate = formatDisplayDate(eventDates, eventStartDate);
      const additionalDatesCount = countAdditionalDates(eventDates);

      const card = cardById.get(eventId);

      return {
        id: eventId,
        title: eventTitle,
        series: card?.series ?? undefined,
        imageUrl: posterUrl || undefined,
        date: displayDate,
        datePrecision: (card?.datePrecision ??
          "day") as TEventCard["datePrecision"],
        city: cityName || "",
        cityId: cityId || undefined,
        styles: styles,
        eventType: eventType || undefined,
        additionalDatesCount: additionalDatesCount,
        status: "visible",
        hasVideos: true, // All events returned have videos by definition
        thumbnailVideoSrc: card?.thumbnailVideoSrc ?? undefined,
        thumbnailTier: (card?.thumbnailTier ??
          undefined) as TEventCard["thumbnailTier"],
        videoCount: card?.videoCount ?? 0,
        sectionCount: card?.sectionCount ?? 0,
      };
    });

    return result;
  } finally {
    await session.close();
  }
}

/**
 * Get all battle sections from all visible events with full video/bracket data
 * Supports pagination for lazy loading
 */
export async function getAllBattleSections(
  limit: number = 10,
  offset: number = 0,
  filters?: VideoFilters
): Promise<CombinedSectionPayload[]> {
  const session = driver.session();

  try {
    const fetchLimit = limit + offset;

    const sortDirection = filters?.sortOrder === "asc" ? "ASC" : "DESC";
    const cityNames =
      filters?.cities
        ?.map((city) => city.trim())
        .filter((city) => city.length > 0) ?? [];
    const cityNamesLower = cityNames.map((c) => c.toLowerCase());
    const styleNames =
      filters?.styles && filters.styles.length > 0
        ? normalizeStyleNames(filters.styles, { strict: false })
        : [];
    const styleNamesLower = styleNames.map((style) => style.toLowerCase());

    const eventConditions = ["(e.status = 'visible' OR e.status IS NULL)"];
    if (typeof filters?.yearFrom === "number") {
      eventConditions.push(
        `e.startDate IS NOT NULL AND size(e.startDate) >= 4 AND toInteger(substring(e.startDate, size(e.startDate) - 4, 4)) >= $yearFrom`
      );
    }
    if (typeof filters?.yearTo === "number") {
      eventConditions.push(
        `e.startDate IS NOT NULL AND size(e.startDate) >= 4 AND toInteger(substring(e.startDate, size(e.startDate) - 4, 4)) <= $yearTo`
      );
    }
    if (cityNames.length > 0) {
      eventConditions.push(
        `EXISTS {
          MATCH (e)-[:IN]->(c:City)
          WHERE toLower(trim(c.name)) IN $cityNamesLower
        }`
      );
    }

    // Build bracket filter conditions for finalsOnly/noPrelims so LIMIT
    // counts only sections that will survive post-processing.
    const bracketFilterParts: string[] = [];
    if (filters?.finalsOnly) {
      bracketFilterParts.push(
        `toLower(b.title) CONTAINS 'final' AND NOT toLower(b.title) CONTAINS 'semi'`
      );
    }
    if (filters?.noPrelims) {
      bracketFilterParts.push(`NOT toLower(b.title) CONTAINS 'pre'`);
    }

    const sectionConditions = [
      bracketFilterParts.length > 0
        ? `(
            EXISTS {
              MATCH (s)<-[:IN]-(v:Video)
            } OR EXISTS {
              MATCH (s)<-[:IN]-(b:Bracket)<-[:IN]-(v:Video)
              WHERE ${bracketFilterParts.join(" AND ")}
            }
          )`
        : `EXISTS {
            MATCH (s)<-[:IN]-(v:Video)
          } OR EXISTS {
            MATCH (s)<-[:IN]-(b:Bracket)<-[:IN]-(v:Video)
          }`,
    ];
    if (styleNames.length > 0) {
      // When bracket filters are active, also apply them to the
      // bracket→video→style EXISTS so the LIMIT counts only sections whose
      // matching-style videos survive bracket filtering.  Without this the
      // Cypher query may include sections whose only style match is on a
      // bracket that gets filtered out in post-processing, causing fewer
      // results than the LIMIT.
      const bracketVideoStyleWhere =
        bracketFilterParts.length > 0
          ? `WHERE toLower(style.name) IN $styleNamesLower AND ${bracketFilterParts.join(" AND ")}`
          : `WHERE toLower(style.name) IN $styleNamesLower`;

      sectionConditions.push(
        `(
          EXISTS {
            MATCH (s)-[:STYLE]->(style:Style)
            WHERE toLower(style.name) IN $styleNamesLower
          }
          OR EXISTS {
            MATCH (s)<-[:IN]-(v:Video)-[:STYLE]->(style:Style)
            WHERE toLower(style.name) IN $styleNamesLower
          }
          OR EXISTS {
            MATCH (s)<-[:IN]-(b:Bracket)<-[:IN]-(v:Video)-[:STYLE]->(style:Style)
            ${bracketVideoStyleWhere}
          }
        )`
      );
    }

    const params: Record<string, unknown> = {
      limit: int(fetchLimit),
    };
    if (cityNames.length > 0) {
      params.cityNamesLower = cityNamesLower;
    }
    if (styleNames.length > 0) {
      params.styleNamesLower = styleNamesLower;
    }
    if (typeof filters?.yearFrom === "number") {
      params.yearFrom = Math.floor(filters.yearFrom);
    }
    if (typeof filters?.yearTo === "number") {
      params.yearTo = Math.floor(filters.yearTo);
    }

    const sectionsResult = await session.run(
      `
      MATCH (e:Event)
      WHERE ${eventConditions.join(" AND ")}
      MATCH (e)<-[:IN]-(s:BattleSection)
      WHERE (${sectionConditions.join(" AND ")})
      WITH e, s,
           CASE
             WHEN e.startDate IS NOT NULL AND size(e.startDate) >= 4 THEN
               toInteger(substring(e.startDate, size(e.startDate) - 4, 4))
             ELSE 0
           END as eventYear
      ORDER BY eventYear ${sortDirection}, e.updatedAt DESC, e.createdAt DESC, COALESCE(s.position, 999999) ASC
      LIMIT $limit
      OPTIONAL MATCH (e)-[:IN]->(c:City)
      // Country-only events reach here with no city, which rendered as a blank
      // label. The direct (:Event)-[:IN]->(:Country) edge gives them a real
      // one. Sentinel cities have no country edge, so they stay blank.
      OPTIONAL MATCH (e)-[:IN]->(k:Country)
      RETURN e.id as eventId, e.title as eventTitle, e.startDate as eventStartDate, e.dates as eventDates, e.updatedAt as eventUpdatedAt, e.createdAt as eventCreatedAt, s.id as sectionId, s.title as sectionTitle, s.description as sectionDescription, c.name as cityName, c.id as cityId, k.name as countryName
      `,
      params
    );

    type ResultItem = CombinedSectionPayload & {
      _sortKey?: {
        eventStartDate: string | null;
        eventUpdatedAt: string | null;
        eventCreatedAt: string | null;
      };
    };

    const result: ResultItem[] = [];
    const seenSectionIds = new Set<string>();

    // Helper function to format event date as "Mar 2026"
    const formatEventDate = (
      dates: string | null | undefined
    ): string | undefined => {
      if (!dates) return undefined;
      try {
        const parsedDates: EventDate[] =
          typeof dates === "string" ? JSON.parse(dates) : dates;
        if (!Array.isArray(parsedDates) || parsedDates.length === 0) {
          return undefined;
        }

        // Parse all dates and find the latest one
        const dateObjects: Date[] = [];
        for (const dateObj of parsedDates) {
          if (dateObj.date) {
            try {
              // Parse MM/DD/YYYY format
              if (dateObj.date.includes("/")) {
                const [month, day, year] = dateObj.date.split("/").map(Number);
                const date = new Date(year, month - 1, day);
                if (!isNaN(date.getTime())) {
                  dateObjects.push(date);
                }
              } else {
                // Fallback for ISO format
                const date = new Date(dateObj.date);
                if (!isNaN(date.getTime())) {
                  dateObjects.push(date);
                }
              }
            } catch {
              // Skip invalid dates
            }
          }
        }

        if (dateObjects.length === 0) {
          return undefined;
        }

        // Find the latest date
        const latestDate = dateObjects.reduce((latest, current) =>
          current > latest ? current : latest
        );

        // Format as "Mar 2026"
        return format(latestDate, "MMM yyyy");
      } catch {
        return undefined;
      }
    };

    const getVideoType = (
      labels: string[] | null | undefined
    ): Video["type"] => {
      if (!labels || labels.length === 0) return "battle";
      if (labels.includes("FreestyleVideo")) return "freestyle";
      if (labels.includes("ChoreographyVideo")) return "choreography";
      if (labels.includes("ClassVideo")) return "class";
      if (labels.includes("OtherVideo")) return "other";
      return "battle";
    };

    const sectionIds: string[] = [];
    for (const record of sectionsResult.records) {
      const sectionId = record.get("sectionId");
      if (sectionId && !sectionIds.includes(sectionId)) {
        sectionIds.push(sectionId);
      }
    }

    if (sectionIds.length === 0) {
      return [];
    }

    const sectionDataResult = await session.run(
      `
      MATCH (s:Section)
      WHERE s.id IN $sectionIds
      OPTIONAL MATCH (s)<-[:IN]-(v:Video)
      OPTIONAL MATCH (v)-[:STYLE]->(vStyle:Style)
      WITH s, v, collect(DISTINCT vStyle.name) as videoStyles
      ORDER BY s.id, COALESCE(v.position, 999999) ASC
      RETURN s.id as sectionId,
             s.applyStylesToVideos as applyStylesToVideos,
             collect({
               id: v.id,
               title: v.title,
               src: v.src,
               srcType: v.srcType,
               labels: CASE WHEN v IS NULL THEN [] ELSE
                 [label IN labels(v) WHERE label IN ['BattleVideo', 'FreestyleVideo', 'ChoreographyVideo', 'ClassVideo', 'OtherVideo']]
               END,
               styles: videoStyles
             }) as directVideos
      `,
      { sectionIds }
    );

    const directVideosBySectionId = new Map<string, Video[]>();
    const applyStylesMap = new Map<string, boolean>();
    const directVideoIds: string[] = [];

    for (const record of sectionDataResult.records) {
      const sectionId = record.get("sectionId") as string;
      const applyStylesToVideos = Boolean(
        record.get("applyStylesToVideos") ?? false
      );
      applyStylesMap.set(sectionId, applyStylesToVideos);

      const rawVideos = (record.get("directVideos") as Array<{
        id: string | null;
        title: string | null;
        src: string | null;
        srcType?: string | null;
        labels?: string[] | null;
        styles?: string[] | null;
      }>) || [];

      const sectionVideos: Video[] = [];
      for (const rawVideo of rawVideos) {
        if (!rawVideo?.id) continue;
        const videoStyles = Array.isArray(rawVideo.styles)
          ? normalizeStyleNames(rawVideo.styles.filter(Boolean), {
              strict: false,
            })
          : [];
        const video: Video = {
          id: rawVideo.id,
          title: rawVideo.title || "",
          src: rawVideo.src || "",
          srcType: rawVideo.srcType === "youtube" ? "youtube" : undefined,
          type: getVideoType(rawVideo.labels || []),
          styles: videoStyles.length > 0 ? videoStyles : undefined,
        };
        sectionVideos.push(video);
        directVideoIds.push(rawVideo.id);
      }

      directVideosBySectionId.set(sectionId, sectionVideos);
    }

    const sectionStylesResult = await session.run(
      `
      MATCH (s:Section)-[:STYLE]->(style:Style)
      WHERE s.id IN $sectionIds
      RETURN s.id as sectionId, collect(style.name) as styles
      `,
      { sectionIds }
    );

    const sectionStylesMap = new Map<string, string[]>();
    for (const record of sectionStylesResult.records) {
      const sectionId = record.get("sectionId") as string;
      const styles = ((record.get("styles") as string[] | null) || []).filter(
        Boolean
      );
      sectionStylesMap.set(
        sectionId,
        normalizeStyleNames(styles, { strict: false })
      );
    }

    const bracketConditions: string[] = [];
    if (filters?.finalsOnly) {
      bracketConditions.push(
        `toLower(b.title) CONTAINS 'final' AND NOT toLower(b.title) CONTAINS 'semi'`
      );
    }
    if (filters?.noPrelims) {
      bracketConditions.push(`NOT toLower(b.title) CONTAINS 'pre'`);
    }

    const bracketConditionSql =
      bracketConditions.length > 0
        ? ` AND ${bracketConditions.join(" AND ")}`
        : "";

    const bracketsResult = await session.run(
      `
      MATCH (s:Section)<-[:IN]-(b:Bracket)
      WHERE s.id IN $sectionIds${bracketConditionSql}
      RETURN s.id as sectionId, b.id as bracketId, b.title as bracketTitle
      ORDER BY s.id, COALESCE(b.position, 999999) ASC
      `,
      { sectionIds }
    );

    const bracketsBySectionId = new Map<string, Bracket[]>();
    const bracketIds: string[] = [];

    for (const record of bracketsResult.records) {
      const sectionId = record.get("sectionId") as string;
      const bracketId = record.get("bracketId") as string;
      const bracketTitle = record.get("bracketTitle") as string;
      if (!bracketId) continue;

      const bracketList = bracketsBySectionId.get(sectionId) || [];
      const bracket: Bracket = {
        id: bracketId,
        title: bracketTitle,
        videos: [],
      };
      bracketList.push(bracket);
      bracketsBySectionId.set(sectionId, bracketList);
      bracketIds.push(bracketId);
    }

    const bracketVideosByBracketId = new Map<string, Video[]>();
    const bracketVideoIds: string[] = [];

    if (bracketIds.length > 0) {
      const bracketVideosResult = await session.run(
        `
        MATCH (b:Bracket)<-[:IN]-(v:Video)
        WHERE b.id IN $bracketIds
        OPTIONAL MATCH (v)-[:STYLE]->(style:Style)
        WITH b, v, collect(DISTINCT style.name) as videoStyles
        ORDER BY b.id, COALESCE(v.position, 999999) ASC
        RETURN b.id as bracketId,
               collect({
                 id: v.id,
                 title: v.title,
                 src: v.src,
                 srcType: v.srcType,
                 labels: [label IN labels(v) WHERE label IN ['BattleVideo', 'FreestyleVideo', 'ChoreographyVideo', 'ClassVideo', 'OtherVideo']],
                 styles: videoStyles
               }) as videos
        `,
        { bracketIds }
      );

      for (const record of bracketVideosResult.records) {
        const bracketId = record.get("bracketId") as string;
        const rawVideos = (record.get("videos") as Array<{
          id: string | null;
          title: string | null;
          src: string | null;
          srcType?: string | null;
          labels?: string[] | null;
          styles?: string[] | null;
        }>) || [];
        const bracketVideos: Video[] = [];

        for (const rawVideo of rawVideos) {
          if (!rawVideo?.id) continue;
          const videoStyles = Array.isArray(rawVideo.styles)
            ? normalizeStyleNames(rawVideo.styles.filter(Boolean), {
                strict: false,
              })
            : [];
          const video: Video = {
            id: rawVideo.id,
            title: rawVideo.title || "",
            src: rawVideo.src || "",
            srcType: rawVideo.srcType === "youtube" ? "youtube" : undefined,
            type: getVideoType(rawVideo.labels || []),
            styles: videoStyles.length > 0 ? videoStyles : undefined,
          };
          bracketVideos.push(video);
          bracketVideoIds.push(rawVideo.id);
        }

        bracketVideosByBracketId.set(bracketId, bracketVideos);
      }
    }

    const buildTaggedUsersMap = async (videoIds: string[]) => {
      const taggedUsersMap = new Map<string, any>();
      if (videoIds.length === 0) return taggedUsersMap;

      const taggedUsersResult = await session.run(
        `
        MATCH (v:Video)
        WHERE v.id IN $videoIds
        OPTIONAL MATCH (v)<-[:WINNER]-(winner:User)
        OPTIONAL MATCH (v)<-[:DANCER]-(dancer:User)
        OPTIONAL MATCH (v)<-[:CHOREOGRAPHER]-(choreographer:User)
        OPTIONAL MATCH (v)<-[:TEACHER]-(teacher:User)
        WITH v,
             collect(DISTINCT {
               id: winner.id,
               displayName: winner.displayName,
               username: winner.username,
               avatar: winner.avatar,
               image: winner.image
             }) as allWinners,
             collect(DISTINCT {
               id: dancer.id,
               displayName: dancer.displayName,
               username: dancer.username,
               avatar: dancer.avatar,
               image: dancer.image
             }) as allDancers,
             collect(DISTINCT {
               id: choreographer.id,
               displayName: choreographer.displayName,
               username: choreographer.username,
               avatar: choreographer.avatar,
               image: choreographer.image
             }) as allChoreographers,
             collect(DISTINCT {
               id: teacher.id,
               displayName: teacher.displayName,
               username: teacher.username,
               avatar: teacher.avatar,
               image: teacher.image
             }) as allTeachers
        RETURN v.id as videoId,
               [w in allWinners WHERE w.id IS NOT NULL] as taggedWinners,
               [d in allDancers WHERE d.id IS NOT NULL] as taggedDancers,
               [c in allChoreographers WHERE c.id IS NOT NULL] as taggedChoreographers,
               [t in allTeachers WHERE t.id IS NOT NULL] as taggedTeachers
        `,
        { videoIds }
      );

      for (const tagRecord of taggedUsersResult.records) {
        const videoId = tagRecord.get("videoId");
        taggedUsersMap.set(videoId, {
          taggedWinners: tagRecord.get("taggedWinners"),
          taggedDancers: tagRecord.get("taggedDancers"),
          taggedChoreographers: tagRecord.get("taggedChoreographers"),
          taggedTeachers: tagRecord.get("taggedTeachers"),
        });
      }

      return taggedUsersMap;
    };

    const directTaggedUsersMap = await buildTaggedUsersMap(directVideoIds);
    const bracketTaggedUsersMap = await buildTaggedUsersMap(bracketVideoIds);

    const applyTaggedUsers = (
      videos: Video[],
      taggedUsersMap: Map<string, any>
    ) => {
      for (const video of videos) {
        const taggedUsers = taggedUsersMap.get(video.id) || {};
        video.taggedWinners = taggedUsers.taggedWinners || undefined;
        video.taggedDancers = taggedUsers.taggedDancers || undefined;
        video.taggedChoreographers = taggedUsers.taggedChoreographers || undefined;
        video.taggedTeachers = taggedUsers.taggedTeachers || undefined;
      }
    };

    for (const [sectionId, videos] of directVideosBySectionId.entries()) {
      applyTaggedUsers(videos, directTaggedUsersMap);
    }

    for (const [bracketId, videos] of bracketVideosByBracketId.entries()) {
      applyTaggedUsers(videos, bracketTaggedUsersMap);
    }

    for (const [sectionId, bracketList] of bracketsBySectionId.entries()) {
      for (const bracket of bracketList) {
        bracket.videos = bracketVideosByBracketId.get(bracket.id) || [];
      }
    }

    for (const record of sectionsResult.records) {
      const sectionId = record.get("sectionId");
      if (seenSectionIds.has(sectionId)) continue;
      seenSectionIds.add(sectionId);

      const eventId = record.get("eventId");
      const eventTitle = record.get("eventTitle");
      const eventStartDate = record.get("eventStartDate") as string | null;
      const eventDates = record.get("eventDates") as string | null;
      const eventUpdatedAt = record.get("eventUpdatedAt") as string | null;
      const eventCreatedAt = record.get("eventCreatedAt") as string | null;
      const sectionTitle = record.get("sectionTitle");
      const sectionDescription = record.get("sectionDescription");
      // Fall back to the country when the event has no real city: a
      // country-only event rendered a BLANK location on /watch before the
      // :Country edge existed (198 of 500 sections, measured). Sentinels carry
      // no country edge, so they stay blank rather than reading "Unknown".
      const rawCityName = record.get("cityName") as string | null;
      const rawCityId = record.get("cityId") as string | null;
      const countryName = record.get("countryName") as string | null;
      const cityName =
        rawCityName && !isSentinelCityId(rawCityId)
          ? rawCityName
          : (countryName ?? rawCityName);

      const formattedEventDate = formatEventDate(eventDates);

      const sectionVideos = directVideosBySectionId.get(sectionId) || [];
      const bracketList = bracketsBySectionId.get(sectionId) || [];
      const hasBrackets = bracketList.length > 0;

      const combinedVideos: Video[] = [];
      const seenVideoIds = new Set<string>();
      const videoToBracket: Array<{ videoId: string; bracket: Bracket }> = [];
      if (hasBrackets) {
        for (const bracket of bracketList) {
          for (const v of bracket.videos) {
            if (seenVideoIds.has(v.id)) continue;
            seenVideoIds.add(v.id);
            combinedVideos.push(v);
            videoToBracket.push({ videoId: v.id, bracket });
          }
        }
      }
      if (sectionVideos.length > 0) {
        for (const v of sectionVideos) {
          if (seenVideoIds.has(v.id)) continue;
          seenVideoIds.add(v.id);
          combinedVideos.push(v);
        }
      }

      const styles = sectionStylesMap.get(sectionId) || [];
      const section: Section = {
        id: sectionId,
        title: sectionTitle,
        description: sectionDescription as string | undefined,
        sectionType: "Battle",
        hasBrackets,
        videos: combinedVideos,
        brackets: bracketList,
        styles: styles.length > 0 ? styles : undefined,
        applyStylesToVideos: applyStylesMap.get(sectionId) || false,
      };

      result.push({
        section,
        eventId,
        eventTitle,
        city: cityName || undefined,
        eventDate: formattedEventDate,
        videoToBracket: videoToBracket.length > 0 ? videoToBracket : undefined,
        _sortKey: {
          eventStartDate,
          eventUpdatedAt,
          eventCreatedAt,
        },
      });
    }

    // Helper function to convert MM/DD/YYYY to YYYY-MM-DD for sorting
    const convertDateForSorting = (dateStr: string | null): string => {
      if (!dateStr || !dateStr.includes("/")) return "";
      const parts = dateStr.split("/");
      if (parts.length !== 3) return "";
      const [month, day, year] = parts;
      const paddedMonth = month.padStart(2, "0");
      const paddedDay = day.padStart(2, "0");
      return `${year}-${paddedMonth}-${paddedDay}`;
    };

    // Sort by event date (most recent first), then by updatedAt, createdAt
    result.sort((a, b) => {
      if (!a._sortKey || !b._sortKey) return 0;

      const dateA = convertDateForSorting(a._sortKey.eventStartDate);
      const dateB = convertDateForSorting(b._sortKey.eventStartDate);

      // Compare by date first (most recent first)
      if (dateA && dateB) {
        const comparison = dateB.localeCompare(dateA); // DESC order
        if (comparison !== 0) return comparison;
      } else if (dateA)
        return -1; // A has date, B doesn't - A comes first
      else if (dateB) return 1; // B has date, A doesn't - B comes first

      // Fallback to updatedAt
      if (a._sortKey.eventUpdatedAt && b._sortKey.eventUpdatedAt) {
        const updatedComparison = (
          b._sortKey.eventUpdatedAt as string
        ).localeCompare(a._sortKey.eventUpdatedAt as string);
        if (updatedComparison !== 0) return updatedComparison;
      }

      // Fallback to createdAt
      if (a._sortKey.eventCreatedAt && b._sortKey.eventCreatedAt) {
        return (b._sortKey.eventCreatedAt as string).localeCompare(
          a._sortKey.eventCreatedAt as string
        );
      }

      return 0;
    });

    // Remove sort keys before returning and apply pagination
    return result
      .map(({ _sortKey, ...rest }) => rest)
      .slice(offset, offset + limit);
  } finally {
    await session.close();
  }
}

/**
 * Get all sections for a specific event with full video/bracket data
 * Includes all section types (not just BattleSection) that have videos
 * Loads ALL sections regardless of count (no pagination)
 */
export async function getEventSections(
  eventId: string
): Promise<CombinedSectionPayload[]> {
  const session = driver.session();

  try {
    // First verify event exists and get event details
    const eventResult = await session.run(
      `
      MATCH (e:Event {id: $eventId})
      WHERE (e.status = 'visible' OR e.status IS NULL)
      OPTIONAL MATCH (e)-[:IN]->(c:City)
      RETURN e.id as eventId, e.title as eventTitle, e.startDate as eventStartDate, 
             e.dates as eventDates, e.updatedAt as eventUpdatedAt, e.createdAt as eventCreatedAt,
             c.name as cityName
      `,
      { eventId }
    );

    if (eventResult.records.length === 0) {
      return [];
    }

    const eventRecord = eventResult.records[0];
    const eventTitle = eventRecord.get("eventTitle");
    const eventStartDate = eventRecord.get("eventStartDate") as string | null;
    const eventDates = eventRecord.get("eventDates") as string | null;
    const eventUpdatedAt = eventRecord.get("eventUpdatedAt") as string | null;
    const eventCreatedAt = eventRecord.get("eventCreatedAt") as string | null;
    const cityName = eventRecord.get("cityName") as string | null;

    // Helper function to format event date as "Mar 2026"
    const formatEventDate = (
      dates: string | null | undefined
    ): string | undefined => {
      if (!dates) return undefined;
      try {
        const parsedDates: EventDate[] =
          typeof dates === "string" ? JSON.parse(dates) : dates;
        if (!Array.isArray(parsedDates) || parsedDates.length === 0) {
          return undefined;
        }

        // Parse all dates and find the latest one
        const dateObjects: Date[] = [];
        for (const dateObj of parsedDates) {
          if (dateObj.date) {
            try {
              // Parse MM/DD/YYYY format
              if (dateObj.date.includes("/")) {
                const [month, day, year] = dateObj.date.split("/").map(Number);
                const date = new Date(year, month - 1, day);
                if (!isNaN(date.getTime())) {
                  dateObjects.push(date);
                }
              } else {
                // Fallback for ISO format
                const date = new Date(dateObj.date);
                if (!isNaN(date.getTime())) {
                  dateObjects.push(date);
                }
              }
            } catch {
              // Skip invalid dates
            }
          }
        }

        if (dateObjects.length === 0) {
          return undefined;
        }

        // Find the latest date
        const latestDate = dateObjects.reduce((latest, current) =>
          current > latest ? current : latest
        );

        // Format as "Mar 2026"
        return format(latestDate, "MMM yyyy");
      } catch {
        return undefined;
      }
    };

    const formattedEventDate = formatEventDate(eventDates);

    // Get all sections for this event (all types, not just BattleSection)
    // Include sections that have videos directly OR in brackets
    const sectionsResult = await session.run(
      `
      MATCH (e:Event {id: $eventId})<-[:IN]-(s:Section)
      WHERE EXISTS {
        MATCH (s)<-[:IN]-(v:Video)
      } OR EXISTS {
        MATCH (s)<-[:IN]-(b:Bracket)<-[:IN]-(v:Video)
      }
      RETURN s.id as sectionId, s.title as sectionTitle, s.description as sectionDescription
      ORDER BY COALESCE(s.position, 999999) ASC
      `,
      { eventId }
    );

    const result: CombinedSectionPayload[] = [];
    const seenSectionIds = new Set<string>();

    for (const record of sectionsResult.records) {
      const sectionId = record.get("sectionId");
      if (seenSectionIds.has(sectionId)) continue;
      seenSectionIds.add(sectionId);

      const sectionTitle = record.get("sectionTitle");
      const sectionDescription = record.get("sectionDescription");

      // Get section with videos and brackets (one section → combine all its brackets)
      const sectionDataResult = await session.run(
        `
        MATCH (s:Section {id: $sectionId})
        OPTIONAL MATCH (s)<-[:IN]-(v:Video)
        OPTIONAL MATCH (s)<-[:IN]-(b:Bracket)
        OPTIONAL MATCH (b)<-[:IN]-(v2:Video)
        WITH s, 
             collect(DISTINCT v) as directVideos,
             collect(DISTINCT b) as brackets,
             collect(DISTINCT v2) as bracketVideos
        RETURN s.id as id, s.title as title, s.description as description,
               s.applyStylesToVideos as applyStylesToVideos,
               directVideos, brackets, bracketVideos
        `,
        { sectionId }
      );

      if (sectionDataResult.records.length === 0) continue;

      const sectionRecord = sectionDataResult.records[0];
      const directVideos = sectionRecord.get("directVideos") as any[];
      const brackets = sectionRecord.get("brackets") as any[];
      const bracketVideos = sectionRecord.get("bracketVideos") as any[];
      const hasBrackets = brackets.length > 0;

      // Get section type
      const sectionTypeResult = await session.run(
        `
        MATCH (s:Section {id: $sectionId})
        RETURN [label IN labels(s) WHERE label IN ['BattleSection', 'CompetitionSection', 'PerformanceSection', 'ExhibitionSection', 'ShowcaseSection', 'ClassSection', 'SessionSection', 'PartySection', 'OtherSection']] as sectionTypeLabels
        `,
        { sectionId }
      );

      const sectionTypeLabels =
        sectionTypeResult.records.length > 0
          ? (sectionTypeResult.records[0].get("sectionTypeLabels") as string[])
          : [];
      const sectionType =
        sectionTypeLabels.length > 0
          ? sectionTypeLabels[0]
              .replace("Section", "")
              .replace(/([A-Z])/g, " $1")
              .trim()
          : null;

      // Get section styles
      const stylesResult = await session.run(
        `
        MATCH (s:Section {id: $sectionId})-[:STYLE]->(style:Style)
        RETURN collect(style.name) as styles
        `,
        { sectionId }
      );

      const styles =
        stylesResult.records.length > 0
          ? (stylesResult.records[0].get("styles") as string[])
          : [];

      // Get direct section videos with full data
      const sectionVideos: Video[] = [];
      if (directVideos.length > 0) {
        const videoIds = directVideos.map((v) => v.properties.id);
        const videoDataResult = await session.run(
          `
          MATCH (v:Video)
          WHERE v.id IN $videoIds
          OPTIONAL MATCH (v)-[:STYLE]->(style:Style)
          WITH v, collect(style.name) as videoStyles
          ORDER BY COALESCE(v.position, 999999) ASC
          RETURN v.id as id, v.title as title, v.src as src, v.srcType as srcType,
                 [label IN labels(v) WHERE label IN ['BattleVideo', 'FreestyleVideo', 'ChoreographyVideo', 'ClassVideo', 'OtherVideo']] as videoLabels,
                 videoStyles
          `,
          { videoIds }
        );

        // Get tagged users for direct videos
        const taggedUsersResult = await session.run(
          `
          MATCH (v:Video)
          WHERE v.id IN $videoIds
          OPTIONAL MATCH (v)<-[:WINNER]-(winner:User)
          OPTIONAL MATCH (v)<-[:DANCER]-(dancer:User)
          OPTIONAL MATCH (v)<-[:CHOREOGRAPHER]-(choreographer:User)
          OPTIONAL MATCH (v)<-[:TEACHER]-(teacher:User)
          WITH v,
               collect(DISTINCT {
                 id: winner.id,
                 displayName: winner.displayName,
                 username: winner.username,
                 avatar: winner.avatar,
                 image: winner.image
               }) as allWinners,
               collect(DISTINCT {
                 id: dancer.id,
                 displayName: dancer.displayName,
                 username: dancer.username,
                 avatar: dancer.avatar,
                 image: dancer.image
               }) as allDancers,
               collect(DISTINCT {
                 id: choreographer.id,
                 displayName: choreographer.displayName,
                 username: choreographer.username,
                 avatar: choreographer.avatar,
                 image: choreographer.image
               }) as allChoreographers,
               collect(DISTINCT {
                 id: teacher.id,
                 displayName: teacher.displayName,
                 username: teacher.username,
                 avatar: teacher.avatar,
                 image: teacher.image
               }) as allTeachers
          RETURN v.id as videoId,
                 [w in allWinners WHERE w.id IS NOT NULL] as taggedWinners,
                 [d in allDancers WHERE d.id IS NOT NULL] as taggedDancers,
                 [c in allChoreographers WHERE c.id IS NOT NULL] as taggedChoreographers,
                 [t in allTeachers WHERE t.id IS NOT NULL] as taggedTeachers
          `,
          { videoIds }
        );

        const taggedUsersMap = new Map<string, any>();
        for (const tagRecord of taggedUsersResult.records) {
          const videoId = tagRecord.get("videoId");
          taggedUsersMap.set(videoId, {
            taggedWinners: tagRecord.get("taggedWinners"),
            taggedDancers: tagRecord.get("taggedDancers"),
            taggedChoreographers: tagRecord.get("taggedChoreographers"),
            taggedTeachers: tagRecord.get("taggedTeachers"),
          });
        }

        for (const videoRecord of videoDataResult.records) {
          const videoId = videoRecord.get("id");
          const videoLabels = videoRecord.get("videoLabels") as string[];
          let videoType: Video["type"] = "battle";
          if (videoLabels.includes("FreestyleVideo")) {
            videoType = "freestyle";
          } else if (videoLabels.includes("ChoreographyVideo")) {
            videoType = "choreography";
          } else if (videoLabels.includes("ClassVideo")) {
            videoType = "class";
          } else if (videoLabels.includes("OtherVideo")) {
            videoType = "other";
          }

          const videoStyles = videoRecord.get("videoStyles") as string[];
          const taggedUsers = taggedUsersMap.get(videoId) || {};

          sectionVideos.push({
            id: videoId,
            title: videoRecord.get("title"),
            src: videoRecord.get("src"),
            srcType:
              videoRecord.get("srcType") === "youtube" ? "youtube" : undefined,
            type: videoType,
            styles: videoStyles.length > 0 ? videoStyles : undefined,
            taggedWinners: taggedUsers.taggedWinners || undefined,
            taggedDancers: taggedUsers.taggedDancers || undefined,
            taggedChoreographers: taggedUsers.taggedChoreographers || undefined,
            taggedTeachers: taggedUsers.taggedTeachers || undefined,
          });
        }
      }

      // Get bracket videos with full data
      const bracketList: Bracket[] = [];
      if (hasBrackets && brackets.length > 0) {
        const bracketIds = brackets.map((b) => b.properties.id);
        const bracketDataResult = await session.run(
          `
          MATCH (b:Bracket)
          WHERE b.id IN $bracketIds
          RETURN b.id as id, b.title as title
          ORDER BY COALESCE(b.position, 999999) ASC
          `,
          { bracketIds }
        );

        // Get videos for each bracket
        for (const bracketRecord of bracketDataResult.records) {
          const bracketId = bracketRecord.get("id");
          const bracketTitle = bracketRecord.get("title");

          const bracketVideosResult = await session.run(
            `
            MATCH (b:Bracket {id: $bracketId})<-[:IN]-(v:Video)
            OPTIONAL MATCH (v)-[:STYLE]->(style:Style)
            WITH v, collect(style.name) as videoStyles
            ORDER BY COALESCE(v.position, 999999) ASC
            RETURN v.id as id, v.title as title, v.src as src, v.srcType as srcType,
                   [label IN labels(v) WHERE label IN ['BattleVideo', 'FreestyleVideo', 'ChoreographyVideo', 'ClassVideo', 'OtherVideo']] as videoLabels,
                   videoStyles
            `,
            { bracketId }
          );

          // Get tagged users for bracket videos
          const bracketVideoIds = bracketVideosResult.records.map((r) =>
            r.get("id")
          );
          const bracketTaggedUsersResult = await session.run(
            `
            MATCH (v:Video)
            WHERE v.id IN $videoIds
            OPTIONAL MATCH (v)<-[:WINNER]-(winner:User)
            OPTIONAL MATCH (v)<-[:DANCER]-(dancer:User)
            OPTIONAL MATCH (v)<-[:CHOREOGRAPHER]-(choreographer:User)
            OPTIONAL MATCH (v)<-[:TEACHER]-(teacher:User)
            WITH v,
                 collect(DISTINCT {
                   id: winner.id,
                   displayName: winner.displayName,
                   username: winner.username,
                   avatar: winner.avatar,
                   image: winner.image
                 }) as allWinners,
                 collect(DISTINCT {
                   id: dancer.id,
                   displayName: dancer.displayName,
                   username: dancer.username,
                   avatar: dancer.avatar,
                   image: dancer.image
                 }) as allDancers,
                 collect(DISTINCT {
                   id: choreographer.id,
                   displayName: choreographer.displayName,
                   username: choreographer.username,
                   avatar: choreographer.avatar,
                   image: choreographer.image
                 }) as allChoreographers,
                 collect(DISTINCT {
                   id: teacher.id,
                   displayName: teacher.displayName,
                   username: teacher.username,
                   avatar: teacher.avatar,
                   image: teacher.image
                 }) as allTeachers
            RETURN v.id as videoId,
                   [w in allWinners WHERE w.id IS NOT NULL] as taggedWinners,
                   [d in allDancers WHERE d.id IS NOT NULL] as taggedDancers,
                   [c in allChoreographers WHERE c.id IS NOT NULL] as taggedChoreographers,
                   [t in allTeachers WHERE t.id IS NOT NULL] as taggedTeachers
            `,
            { videoIds: bracketVideoIds }
          );

          const bracketTaggedUsersMap = new Map<string, any>();
          for (const tagRecord of bracketTaggedUsersResult.records) {
            const videoId = tagRecord.get("videoId");
            bracketTaggedUsersMap.set(videoId, {
              taggedWinners: tagRecord.get("taggedWinners"),
              taggedDancers: tagRecord.get("taggedDancers"),
              taggedChoreographers: tagRecord.get("taggedChoreographers"),
              taggedTeachers: tagRecord.get("taggedTeachers"),
            });
          }

          const bracketVideos: Video[] = [];
          for (const videoRecord of bracketVideosResult.records) {
            const videoId = videoRecord.get("id");
            const videoLabels = videoRecord.get("videoLabels") as string[];
            let videoType: Video["type"] = "battle";
            if (videoLabels.includes("FreestyleVideo")) {
              videoType = "freestyle";
            } else if (videoLabels.includes("ChoreographyVideo")) {
              videoType = "choreography";
            } else if (videoLabels.includes("ClassVideo")) {
              videoType = "class";
            } else if (videoLabels.includes("OtherVideo")) {
              videoType = "other";
            }

            const videoStyles = videoRecord.get("videoStyles") as string[];
            const taggedUsers = bracketTaggedUsersMap.get(videoId) || {};

            bracketVideos.push({
              id: videoId,
              title: videoRecord.get("title"),
              src: videoRecord.get("src"),
              srcType:
                videoRecord.get("srcType") === "youtube" ? "youtube" : undefined,
              type: videoType,
              styles: videoStyles.length > 0 ? videoStyles : undefined,
              taggedWinners: taggedUsers.taggedWinners || undefined,
              taggedDancers: taggedUsers.taggedDancers || undefined,
              taggedChoreographers:
                taggedUsers.taggedChoreographers || undefined,
              taggedTeachers: taggedUsers.taggedTeachers || undefined,
            });
          }

          bracketList.push({
            id: bracketId,
            title: bracketTitle,
            videos: bracketVideos,
          });
        }
      }

      // Build one full section per column (brackets combined server-side)
      const combinedVideos: Video[] = [];
      const videoToBracket: Array<{ videoId: string; bracket: Bracket }> = [];
      if (hasBrackets && bracketList.length > 0) {
        for (const bracket of bracketList) {
          for (const v of bracket.videos) {
            combinedVideos.push(v);
            videoToBracket.push({ videoId: v.id, bracket });
          }
        }
      }
      if (sectionVideos.length > 0) {
        combinedVideos.push(...sectionVideos);
      }

      const section: Section = {
        id: sectionId,
        title: sectionTitle,
        description: sectionDescription as string | undefined,
        sectionType: sectionType as any,
        hasBrackets,
        videos: combinedVideos,
        brackets: bracketList,
        styles: styles.length > 0 ? styles : undefined,
        applyStylesToVideos: sectionRecord.get("applyStylesToVideos") || false,
      };

      result.push({
        section,
        eventId,
        eventTitle,
        city: cityName || undefined,
        eventDate: formattedEventDate,
        videoToBracket: videoToBracket.length > 0 ? videoToBracket : undefined,
      });
    }

    return result;
  } finally {
    await session.close();
  }
}

// ---------------------------------------------------------------------------
// Contribution write path (Phase 2)
//
// These are deliberately narrow single-field writes. They exist because the
// full `editEvent` path requires page ownership, and auto-published events have
// no creator — so `canUpdateEvent` can never pass for a stranger. A correction
// is a fact, not an edit.
//
// Each returns the exact prior value so the caller can persist it as
// `Contribution.oldValue` in the same transaction that records the change. A
// correction that cannot reconstruct the prior state is a bug: revert is the
// only safety mechanism these writes have.
// ---------------------------------------------------------------------------

/**
 * Repoint an event at a different city.
 *
 * Goes through the same MERGE + country-edge path as `editEvent`: a raw string
 * write here would create orphan (:City) nodes with no slug and break
 * /cities/[slug]. The caller must have already run the place_id through
 * `resolveAndUpsertCityForWrite`.
 */
export async function setEventCityInGraph(
  eventId: string,
  canonicalCity: City
): Promise<{ id: string; name: string } | null> {
  const session = driver.session();
  const citySlug = canonicalCity.slug || generateCitySlug(canonicalCity);

  try {
    const prior = await session.run(
      `MATCH (e:Event {id: $eventId})
       OPTIONAL MATCH (e)-[:IN]->(c:City)
       RETURN c.id AS id, c.name AS name`,
      { eventId }
    );

    if (prior.records.length === 0) {
      throw new Error(`Event ${eventId} not found in graph`);
    }

    const priorId = prior.records[0].get("id");
    const oldCity = priorId
      ? { id: priorId, name: prior.records[0].get("name") }
      : null;

    await session.run(
      `MATCH (e:Event {id: $eventId})
       WITH e
       OPTIONAL MATCH (e)-[i:IN]->(:City)
       DELETE i
       WITH e
       MERGE (c:City {id: $city.id})
       ON CREATE SET
         c.name = $city.name,
         c.countryCode = $city.countryCode,
         c.region = $city.region,
         c.timezone = $city.timezone,
         c.latitude = $city.latitude,
         c.longitude = $city.longitude,
         c.slug = $citySlug
       ON MATCH SET
         c.name = $city.name,
         c.countryCode = $city.countryCode,
         c.region = $city.region,
         c.timezone = $city.timezone,
         c.latitude = $city.latitude,
         c.longitude = $city.longitude,
         c.slug = $citySlug
       MERGE (e)-[:IN]->(c)
       SET e.updatedAt = $updatedAt` + COUNTRY_EDGE_CYPHER,
      {
        eventId,
        city: canonicalCity,
        citySlug,
        countryCode: countryCodeForCity(canonicalCity),
        updatedAt: new Date().toISOString(),
      }
    );

    return oldCity;
  } finally {
    await session.close();
  }
}

/**
 * File an event that has no known city under a country, or under none.
 *
 * Only the event's own edge changes. `placeholderCityId` is the sentinel to
 * leave it on ("unknown"), or null for no city node at all; the placeholder is
 * shared by every such event, so it must never be linked to a country itself.
 * Any real city is removed, which is what undoing a city correction needs.
 */
export async function setEventCountryOnlyInGraph(
  eventId: string,
  placeholderCityId: string | null,
  countryCode: string | null
): Promise<{ id: string; name: string } | null> {
  const session = driver.session();
  try {
    const country = getCountry(countryCode);
    const result = await session.run(
      `MATCH (e:Event {id: $eventId})
       OPTIONAL MATCH (e)-[i:IN]->(old:City)
       OPTIONAL MATCH (e)-[k:IN]->(:Country)
       WITH e, collect(DISTINCT i) AS cityEdges, collect(DISTINCT k) AS countryEdges,
            head(collect(old.id)) AS oldId, head(collect(old.name)) AS oldName
       FOREACH (edge IN cityEdges | DELETE edge)
       FOREACH (edge IN countryEdges | DELETE edge)
       WITH e, oldId, oldName
       OPTIONAL MATCH (p:City {id: $placeholderCityId})
       FOREACH (_ IN CASE WHEN p IS NULL THEN [] ELSE [1] END |
         MERGE (e)-[:IN]->(p)
       )
       FOREACH (_ IN CASE WHEN $countryCode IS NULL THEN [] ELSE [1] END |
         MERGE (c:Country {code: $countryCode})
         ON CREATE SET c.name = $countryName, c.slug = $countrySlug
         MERGE (e)-[:IN]->(c)
       )
       SET e.updatedAt = $updatedAt
       RETURN oldId, oldName`,
      {
        eventId,
        placeholderCityId,
        countryCode: country?.code ?? null,
        countryName: country?.name ?? null,
        countrySlug: country?.slug ?? null,
        updatedAt: new Date().toISOString(),
      }
    );

    if (result.records.length === 0) {
      throw new Error(`Event ${eventId} not found in graph`);
    }
    const id = result.records[0].get("oldId");
    return id ? { id, name: result.records[0].get("oldName") } : null;
  } finally {
    await session.close();
  }
}

/**
 * The placeholder city an event without a real one hangs off, or null for none.
 * Throws if it has a real city after all, so nobody detaches that by mistake.
 */
export async function getEventPlaceholderCityId(
  eventId: string
): Promise<string | null> {
  const session = driver.session();
  try {
    const result = await session.run(
      `MATCH (:Event {id: $eventId})-[:IN]->(c:City)
       RETURN c.id AS id`,
      { eventId }
    );
    const id = result.records[0]?.get("id") ?? null;
    if (id && !isSentinelCityId(id)) {
      throw new Error(`Event ${eventId} already has a city`);
    }
    return id;
  } finally {
    await session.close();
  }
}

/**
 * Set an event's title, returning the prior one.
 */
export async function setEventTitleInGraph(
  eventId: string,
  title: string
): Promise<string | null> {
  const session = driver.session();
  try {
    const result = await session.run(
      `MATCH (e:Event {id: $eventId})
       WITH e, e.title AS oldTitle
       SET e.title = $title, e.updatedAt = $updatedAt
       RETURN oldTitle`,
      { eventId, title, updatedAt: new Date().toISOString() }
    );

    if (result.records.length === 0) {
      throw new Error(`Event ${eventId} not found in graph`);
    }

    return result.records[0].get("oldTitle");
  } finally {
    await session.close();
  }
}

/**
 * Set an event's series (the edition-agnostic name), returning the prior one.
 */
export async function setEventSeriesInGraph(
  eventId: string,
  series: string | null
): Promise<string | null> {
  const session = driver.session();
  try {
    const result = await session.run(
      `MATCH (e:Event {id: $eventId})
       WITH e, e.series AS oldSeries
       SET e.series = $series, e.updatedAt = $updatedAt
       RETURN oldSeries`,
      { eventId, series, updatedAt: new Date().toISOString() }
    );

    if (result.records.length === 0) {
      throw new Error(`Event ${eventId} not found in graph`);
    }

    return result.records[0].get("oldSeries");
  } finally {
    await session.close();
  }
}

/**
 * Replace an event's date, returning the prior `startDate` / `dates` pair.
 *
 * `dates` is stored as a JSON string on the node (matching `insertEvent`), so
 * the prior value is handed back verbatim for the audit row rather than parsed.
 */
export async function setEventDateInGraph(
  eventId: string,
  startDate: string,
  datesJson: string | null
): Promise<{ startDate: string | null; dates: string | null }> {
  const session = driver.session();
  try {
    const result = await session.run(
      `MATCH (e:Event {id: $eventId})
       WITH e, e.startDate AS oldStartDate, e.dates AS oldDates
       SET e.startDate = $startDate,
           e.dates = $dates,
           e.updatedAt = $updatedAt
       RETURN oldStartDate, oldDates`,
      {
        eventId,
        startDate,
        dates: datesJson,
        updatedAt: new Date().toISOString(),
      }
    );

    if (result.records.length === 0) {
      throw new Error(`Event ${eventId} not found in graph`);
    }

    return {
      startDate: result.records[0].get("oldStartDate"),
      dates: result.records[0].get("oldDates"),
    };
  } finally {
    await session.close();
  }
}

/**
 * Replace the event-level style set, returning the prior styles.
 *
 * Styles must already be canonical (`normalizeStyleNames`): the `dance_styles`
 * registry is the authority and an unregistered name would MERGE a (:Style)
 * node that nothing else recognises.
 */
export async function setEventStylesInGraph(
  eventId: string,
  styles: string[]
): Promise<string[]> {
  const session = driver.session();
  try {
    const prior = await session.run(
      `MATCH (e:Event {id: $eventId})
       OPTIONAL MATCH (e)-[:STYLE]->(s:Style)
       RETURN collect(s.name) AS styles`,
      { eventId }
    );

    if (prior.records.length === 0) {
      throw new Error(`Event ${eventId} not found in graph`);
    }

    const oldStyles = (prior.records[0].get("styles") as string[]) ?? [];

    await session.run(
      `MATCH (e:Event {id: $eventId})
       WITH e
       OPTIONAL MATCH (e)-[r:STYLE]->(:Style)
       DELETE r
       WITH e, $styles AS styles
       SET e.updatedAt = $updatedAt
       WITH e, styles
       UNWIND (CASE WHEN size(styles) = 0 THEN [null] ELSE styles END) AS styleName
       FOREACH (_ IN CASE WHEN styleName IS NULL THEN [] ELSE [1] END |
         MERGE (style:Style {name: styleName})
         MERGE (e)-[:STYLE]->(style)
       )`,
      { eventId, styles, updatedAt: new Date().toISOString() }
    );

    return oldStyles;
  } finally {
    await session.close();
  }
}
