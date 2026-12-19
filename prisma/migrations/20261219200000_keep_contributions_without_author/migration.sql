-- Deleting an account that had ever made a correction was refused, halfway
-- through, after the profile had already gone. The corrections stay, because
-- they are evidence about events and not about the person; the author's name
-- comes off them.
ALTER TABLE "contributions" ALTER COLUMN "userId" DROP NOT NULL;

ALTER TABLE "contributions" DROP CONSTRAINT "contributions_userId_fkey";

ALTER TABLE "contributions" ADD CONSTRAINT "contributions_userId_fkey"
  FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;
