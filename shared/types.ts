export type BlockKind = 'activity' | 'transition';

export type BlockCategory =
  | 'sightseeing'
  | 'food'
  | 'activity'
  | 'hotel'
  | 'other';

export type TravelMode = 'transit' | 'walking' | 'driving' | 'bicycling';

export type HotelSlot = 'start' | 'end';

export type HotelTzPolicy = 'follow-tz' | 'pin-local';

export interface Project {
  id: string;
  sessionId: string;
  name: string;
  description: string;
  homeTimezone: string; // IANA timezone, e.g. 'Asia/Tokyo'
  dates: string[]; // Ordered YYYY-MM-DD dates
  createdAt: string;
  updatedAt: string;
}

export interface TripBlock {
  id: string;
  projectId: string;
  kind: BlockKind;
  startUtc: number; // epoch ms
  endUtc: number; // epoch ms
  topic: string;
  location: string;
  address: string;
  lat: number | null;
  lng: number | null;
  category: BlockCategory;
  // Transition-specific fields
  travelMode: TravelMode;
  durationText: string;
  costEstimate: string;
  notes: string;
  updatedBy: 'user' | 'agent';
  createdAt: string;
  updatedAt: string;
}

export interface DayHotel {
  id: string;
  projectId: string;
  slot: HotelSlot;
  localDate: string; // YYYY-MM-DD canonical destination date
  localTimezone: string; // IANA timezone
  localTime: string; // 'HH:MM' or '' (flexible)
  instantUtc: number | null; // epoch ms when localTime is set
  name: string;
  location: string;
  address: string;
  lat: number | null;
  lng: number | null;
  notes: string;
  updatedAt: string;
}

export interface SessionState {
  sessionId: string;
  activeProjectId: string;
  displayTimezone: string;
  hotelTzPolicy: HotelTzPolicy;
  // Ordered node keys: 'blk:<blockId>' or 'hotel:<hotelId>'
  selectedNodes: string[];
  // Currently focused block in editor (activity or transition)
  activeBlockId: string | null;
  updatedAt: string;
}

export interface AppSnapshot {
  session: SessionState;
  projects: Project[];
  activeProject: Project;
  blocks: TripBlock[];
  hotels: DayHotel[];
}

export interface ResolvedEndpoint {
  label: string;
  location: string;
  address: string;
  lat: number | null;
  lng: number | null;
  source: 'Previous Block' | 'Next Block' | 'Day Start Hotel' | 'Day End Hotel' | 'None';
  blockId?: string;
  hotelId?: string;
}
